// Package daily runs the cloud daily runner (SPEC 3.3 wake and delivery, 3.4 daily tier): one sandbox per user
// that runs the daily-tools engine (`dsh --profile daily`) with the user's bot workspace as its working directory.
//
// The engine is a client of the bot host (daily-tools host interface v1): it connects to DAILY_TOOLS_HOST and
// presents DAILY_TOOLS_HOST_TOKEN in host.hello. The sandbox has no network, so DAILY_TOOLS_HOST is a unix socket
// in the gateway directory; every connection on it is piped to the bot host's daily-host port. The token names the
// user and the runner and is signed with the shared service token, so any bot host replica can check it without
// state. Only the bot host ends a runner (engine.idle, or Stop when the bot moves to a device); the sandbox is
// removed when the engine exits.
//
// The bot workspace (engine SQLite, dsh home) lives on the orchestrator's disk under BotDir/<user> and is kept
// between runs. Replicating it to devices (sync's bot change stream) is not done here yet.
package daily

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/gateway"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
)

type Config struct {
	BotDir      string   // per-user bot workspace and dsh home, kept between runs (persistent disk)
	RunDir      string   // per-run sockets, by runner id: unix socket paths must stay short whatever the user id
	SecretsRoot string   // per-run token files (tmpfs)
	Args        []string // the engine: dsh --profile daily
	UID, GID    uint32
	Upstreams   gateway.Upstreams
	Timezone    string // sandbox TZ (defaults to Asia/Shanghai)
	HostAddr    string // the bot host's daily-host endpoint (host:port)
	HostKey     string // signs the host tokens (the shared service token)
	StopGrace   time.Duration
	LeaseRenew  time.Duration
}

// Runner is the state of one user's daily runner.
type Runner struct {
	User      string    `json:"org_user_id"`
	RunnerID  string    `json:"runner_id"`
	State     string    `json:"state"` // running | stopped
	StartedAt time.Time `json:"started_at"`
	Started   bool      `json:"started"` // set on Ensure: this call started it
}

type run struct {
	Runner
	h          executor.Handle
	gw         *gateway.Gateway
	hostLn     net.Listener
	secrets    string
	sockDir    string
	cancel     context.CancelFunc
	leaseToken string
}

type Manager struct {
	cfg  Config
	ex   executor.Executor
	iss  *tokens.Issuer
	sync *syncclient.Client

	mu   sync.Mutex
	runs map[string]*run
	// one Ensure/Stop at a time per user
	locks map[string]*sync.Mutex
}

func New(cfg Config, ex executor.Executor, iss *tokens.Issuer, sc *syncclient.Client) *Manager {
	if cfg.Timezone == "" {
		cfg.Timezone = "Asia/Shanghai"
	}
	if cfg.StopGrace == 0 {
		cfg.StopGrace = 10 * time.Second
	}
	if cfg.LeaseRenew == 0 {
		cfg.LeaseRenew = 5 * time.Minute
	}
	return &Manager{cfg: cfg, ex: ex, iss: iss, sync: sc, runs: map[string]*run{}, locks: map[string]*sync.Mutex{}}
}

func (m *Manager) lock(user string) func() {
	m.mu.Lock()
	l, ok := m.locks[user]
	if !ok {
		l = &sync.Mutex{}
		m.locks[user] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

func (m *Manager) get(user string) *run {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.runs[user]
}

// HostToken is DAILY_TOOLS_HOST_TOKEN: base64url({"u":user,"r":runner,"o":org}) "." base64url(HMAC-SHA256).
// The bot host verifies it with the same key (bothost/src/daily.ts).
func HostToken(key, user, runnerID, orgID string) string {
	body, _ := json.Marshal(map[string]string{"u": user, "r": runnerID, "o": orgID})
	p := base64.RawURLEncoding.EncodeToString(body)
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte("daily-host/1|" + p))
	return p + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// State reports the user's runner.
func (m *Manager) State(user string) Runner {
	if r := m.get(user); r != nil {
		return r.Runner
	}
	return Runner{User: user, State: "stopped"}
}

// Ensure starts the user's runner unless one is running. leaseToken (the cloud bot's lease on bot:<user>), when
// given, is renewed while the runner runs.
func (m *Manager) Ensure(ctx context.Context, user, orgID, dshVersion, leaseToken string) (Runner, error) {
	defer m.lock(user)()
	if r := m.get(user); r != nil {
		if leaseToken != "" {
			r.leaseToken = leaseToken
		}
		return r.Runner, nil
	}
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	r := &run{Runner: Runner{User: user, RunnerID: "dr_" + hex.EncodeToString(b), State: "running", StartedAt: time.Now().UTC(), Started: true}, leaseToken: leaseToken}
	if err := m.start(ctx, r, orgID, dshVersion); err != nil {
		m.teardown(r)
		return Runner{}, err
	}
	m.mu.Lock()
	m.runs[user] = r
	m.mu.Unlock()
	go m.wait(r)
	log.Printf("daily %s: runner %s started", user, r.RunnerID)
	return r.Runner, nil
}

func (m *Manager) start(ctx context.Context, r *run, orgID, dshVersion string) (err error) {
	base := filepath.Join(m.cfg.BotDir, r.User)
	ws, home := filepath.Join(base, "workspace"), filepath.Join(base, "home")
	r.sockDir = filepath.Join(m.cfg.RunDir, r.RunnerID)
	r.secrets = filepath.Join(m.cfg.SecretsRoot, r.RunnerID)
	for _, d := range []string{ws, home, r.sockDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	// The sandbox user owns the bot workspace and home; the socket directory and token files stay root's.
	for _, d := range []string{ws, home} {
		if err := filepath.Walk(d, func(p string, _ os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			return os.Lchown(p, int(m.cfg.UID), int(m.cfg.GID))
		}); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(r.secrets, 0o750); err != nil {
		return err
	}
	if err := os.Chown(r.secrets, 0, int(m.cfg.GID)); err != nil {
		return err
	}
	rctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	// platform-core in the engine launches cloud tasks with a task.launch business token, through the gateway.
	if err := tokens.Keep(rctx, m.iss, r.secrets, int(m.cfg.GID), tokens.Claims{Sub: r.User, OrgID: orgID, TaskID: r.RunnerID},
		[]tokens.Item{{Scope: "gateway", File: "gateway.token", TTL: tokens.MaxTTL}, {Scope: "task.launch", File: tokens.FileName("task.launch"), TTL: tokens.MaxTTL}},
		func(f string, a ...any) { log.Printf("daily %s: "+f, append([]any{r.User}, a...)...) }); err != nil {
		return err
	}
	if r.gw, err = gateway.Start(filepath.Join(r.sockDir, "api.sock"), r.RunnerID, m.cfg.Upstreams); err != nil {
		return fmt.Errorf("gateway: %w", err)
	}
	if r.hostLn, err = m.bridge(filepath.Join(r.sockDir, "daily.sock")); err != nil {
		return fmt.Errorf("daily host socket: %w", err)
	}
	go m.renewLease(rctx, r)
	env := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + executor.HomeMount, "LANG=C.UTF-8", "TZ=" + m.cfg.Timezone,
		"DAILY_TOOLS_HOST=" + executor.SocketMount + "/daily.sock",
		"DAILY_TOOLS_HOST_TOKEN=" + HostToken(m.cfg.HostKey, r.User, r.RunnerID, orgID),
		"CLOISTER_RUNNER_ID=" + r.RunnerID, "CLOISTER_SECRETS_DIR=" + executor.SecretsMount,
		"CLOISTER_GATEWAY_SOCKET=" + executor.SocketMount + "/api.sock",
		"DSH_PROFILE=daily", "DSH_VERSION=" + dshVersion,
	}
	r.h, err = m.ex.Run(ctx, executor.RunSpec{
		ID: r.RunnerID, Args: m.cfg.Args, Env: env, WorkspaceDir: ws, HomeDir: home, SecretsDir: r.secrets, SocketDir: r.sockDir,
		Resources: executor.Tiers["daily"], UID: m.cfg.UID, GID: m.cfg.GID,
	})
	return err
}

// bridge listens on the sandbox's DAILY_TOOLS_HOST socket and pipes each connection to the bot host.
func (m *Manager) bridge(path string) (net.Listener, error) {
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o666); err != nil {
		ln.Close()
		return nil, err
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				up, err := net.DialTimeout("tcp", m.cfg.HostAddr, 10*time.Second)
				if err != nil {
					log.Printf("daily: bot host %s: %v", m.cfg.HostAddr, err)
					return
				}
				defer up.Close()
				done := make(chan struct{}, 2)
				go func() { _, _ = io.Copy(up, c); done <- struct{}{} }()
				go func() { _, _ = io.Copy(c, up); done <- struct{}{} }()
				<-done // either side closing ends the connection
			}()
		}
	}()
	return ln, nil
}

func (m *Manager) renewLease(ctx context.Context, r *run) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(m.cfg.LeaseRenew):
			if tok := r.leaseToken; tok != "" {
				if _, err := m.sync.Renew(ctx, r.User, "bot:"+r.User, tok); err != nil {
					log.Printf("daily %s: lease renew: %v", r.User, err)
				}
			}
		}
	}
}

// wait drains the engine's stdout (its log) and removes the runner when the engine exits.
func (m *Manager) wait(r *run) {
	for line := range r.h.Lines() {
		_ = line
	}
	<-r.h.Exited()
	log.Printf("daily %s: runner %s exited with status %d", r.User, r.RunnerID, r.h.ExitCode())
	defer m.lock(r.User)()
	_ = r.h.Stop(context.Background(), 0)
	m.teardown(r)
	m.mu.Lock()
	if m.runs[r.User] == r {
		delete(m.runs, r.User)
	}
	m.mu.Unlock()
}

// Stop ends the user's runner now (the bot moved to a device). The engine gets SIGTERM, then is killed after the grace.
func (m *Manager) Stop(ctx context.Context, user string) error {
	// Under the same lock as Ensure, so a stop cannot miss a runner that is still starting.
	defer m.lock(user)()
	r := m.get(user)
	if r == nil {
		return nil
	}
	return r.h.Stop(ctx, m.cfg.StopGrace) // wait() tears it down once the process is gone
}

// Purge stops the user's runner and deletes their bot workspace: the member left the organization (PRD F7).
func (m *Manager) Purge(ctx context.Context, user string) error {
	if err := m.Stop(ctx, user); err != nil {
		return err
	}
	// wait() removes the runner once the engine is gone; the directory goes after that, so nothing writes into it.
	deadline := time.Now().Add(m.cfg.StopGrace + 10*time.Second)
	for m.get(user) != nil {
		if time.Now().After(deadline) {
			return fmt.Errorf("runner of %s did not stop", user)
		}
		time.Sleep(100 * time.Millisecond)
	}
	defer m.lock(user)()
	return os.RemoveAll(filepath.Join(m.cfg.BotDir, user))
}

// Export writes the user's bot workspace (engine SQLite, dsh home) as a gzipped tar. found is false when the user has none.
func (m *Manager) Export(user string, w io.Writer) (found bool, err error) {
	root := filepath.Join(m.cfg.BotDir, user)
	if st, serr := os.Stat(root); serr != nil || !st.IsDir() {
		return false, nil
	}
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		rel, _ := filepath.Rel(root, p)
		if rel == "." || !(d.Type().IsRegular() || d.IsDir()) {
			return nil // sockets and links are not part of the member's data
		}
		info, ierr := d.Info()
		if ierr != nil {
			return ierr
		}
		h, herr := tar.FileInfoHeader(info, "")
		if herr != nil {
			return herr
		}
		h.Name = filepath.ToSlash(rel)
		h.Uid, h.Gid, h.Uname, h.Gname = 0, 0, "", ""
		if err := tw.WriteHeader(h); err != nil || d.IsDir() {
			return err
		}
		f, oerr := os.Open(p)
		if oerr != nil {
			return oerr
		}
		defer f.Close()
		// The size in the header is fixed: copy exactly that much even if the file grew meanwhile.
		_, cerr := io.CopyN(tw, f, h.Size)
		return cerr
	})
	if err != nil {
		return true, err
	}
	if err = tw.Close(); err != nil {
		return true, err
	}
	return true, gz.Close()
}

func (m *Manager) teardown(r *run) {
	if r.cancel != nil {
		r.cancel()
	}
	if r.hostLn != nil {
		_ = r.hostLn.Close()
	}
	if r.gw != nil {
		_ = r.gw.Close()
	}
	_ = os.RemoveAll(r.secrets)
	if r.sockDir != "" {
		_ = os.RemoveAll(r.sockDir)
	}
}
