// Command orchestrator runs Cloister cloud sandboxes (SPEC 3.4) on containerd.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // The orchestrator image need not ship system zoneinfo.

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/api"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/ctrexec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/daily"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/gateway"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/orch"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
)

func env(name, dflt string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return dflt
}

func need(name string) string {
	v := os.Getenv(name)
	if v == "" {
		log.Fatalf("missing required environment variable %s", name)
	}
	return v
}

func mustURL(name string) *url.URL {
	u, err := url.Parse(need(name))
	if err != nil || u.Scheme == "" {
		log.Fatalf("%s must be an absolute URL", name)
	}
	return u
}

func main() {
	timezone, explicitTimezone := os.LookupEnv("CLOISTER_TIMEZONE")
	if explicitTimezone {
		if _, err := time.LoadLocation(timezone); timezone == "" || timezone == "Local" || err != nil {
			log.Fatal("CLOISTER_TIMEZONE must name a valid IANA time zone")
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	st, err := store.Open(ctx, need("DATABASE_URL"))
	if err != nil {
		log.Fatalf("database: %v", err)
	}
	if err := st.Migrate(ctx, env("ORCHESTRATOR_MIGRATIONS", "migrations")); err != nil {
		log.Fatalf("migrate: %v", err)
	}
	keyPEM := os.Getenv("CLOISTER_BIZ_SIGNING_KEY")
	if f := os.Getenv("CLOISTER_BIZ_SIGNING_KEY_FILE"); f != "" {
		b, err := os.ReadFile(f)
		if err != nil {
			log.Fatal(err)
		}
		keyPEM = string(b)
	}
	if keyPEM == "" {
		log.Fatal("missing CLOISTER_BIZ_SIGNING_KEY or CLOISTER_BIZ_SIGNING_KEY_FILE")
	}
	iss, err := tokens.LoadIssuer(keyPEM)
	if err != nil {
		log.Fatalf("business token key: %v", err)
	}
	ex, err := ctrexec.New(env("CONTAINERD_ADDRESS", "/run/containerd/containerd.sock"), env("CONTAINERD_NAMESPACE", "cloister"), need("SANDBOX_ROOTFS"))
	if err != nil {
		log.Fatal(err)
	}
	uid, _ := strconv.Atoi(env("SANDBOX_UID", "1000"))
	gid, _ := strconv.Atoi(env("SANDBOX_GID", "1000"))
	serviceToken := need("CLOISTER_SERVICE_TOKEN")
	upstreams := gateway.Upstreams{"gatehouse": mustURL("GATEHOUSE_URL"), "cloister": mustURL("CLOISTER_API_URL")}
	if os.Getenv("CLOISTER_ORG_GATEHOUSE_URL") != "" {
		upstreams["organization"] = mustURL("CLOISTER_ORG_GATEHOUSE_URL")
	}
	if os.Getenv("CLOISTER_PROJECT_URL") != "" {
		upstreams["project"] = mustURL("CLOISTER_PROJECT_URL")
	}
	// Blobs move to and from sync several at a time (workspace.transferers): keep that many connections open, not the
	// default transport's two.
	syncTransport := http.DefaultTransport.(*http.Transport).Clone()
	syncTransport.MaxIdleConnsPerHost = 16
	sc := &syncclient.Client{Base: strings.TrimSuffix(need("CLOISTER_SYNC_URL"), "/"), Token: serviceToken, HTTP: &http.Client{Transport: syncTransport}}
	m := orch.New(orch.Config{
		TaskDir:     env("CLOISTER_TASK_DIR", "/var/lib/cloister/tasks"),
		SecretsRoot: env("CLOISTER_SECRETS_ROOT", "/dev/shm/cloister"),
		Args:        strings.Fields(env("SANDBOX_CMD", "/usr/local/bin/node /opt/cloister/project-worker/session-runner.mjs")),
		ProjectArgs: strings.Fields(env("SANDBOX_PROJECT_CMD", "/usr/local/bin/node /opt/cloister/project-worker/project-runner.mjs")),
		UID:         uint32(uid), GID: uint32(gid),
		Upstreams:   upstreams,
		Timezone:    timezone,
		CodeWrapper: os.Getenv("CLOISTER_CODE_WRAPPER"),
	}, st, sc, ex, iss)
	dm := daily.New(daily.Config{
		BotDir:      env("CLOISTER_BOT_DIR", "/var/lib/cloister/bots"),
		RunDir:      env("CLOISTER_DAILY_RUN_DIR", "/run/cloister/daily"),
		SecretsRoot: env("CLOISTER_SECRETS_ROOT", "/dev/shm/cloister"),
		Args:        strings.Fields(env("SANDBOX_DAILY_CMD", "/usr/local/bin/dsh --profile daily")),
		UID:         uint32(uid), GID: uint32(gid), Upstreams: upstreams,
		Timezone: timezone,
		HostAddr: env("BOTHOST_DAILY_ADDR", "bothost:8084"), HostKey: serviceToken,
	}, ex, iss, sc)
	if err := m.Recover(ctx); err != nil {
		log.Fatalf("recover: %v", err)
	}
	a := &api.API{M: m, D: dm, St: st, ServiceToken: serviceToken}
	addr := env("HOST", "0.0.0.0") + ":" + env("PORT", "8082")
	srv := &http.Server{Addr: addr, Handler: a.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Printf("cloister orchestrator listening on %s", addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
