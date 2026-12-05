package orch

// 编排器任务生命周期不变量测试的夹具：真实 Manager + 真实 store（Postgres，INV_DATABASE_URL）+ 假执行器 + 假 sync。
// 没有 Postgres 时测试 Skip（go test ./... 保持绿）。

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
)

func adminURL() string {
	if u := os.Getenv("INV_DATABASE_URL"); u != "" {
		return u
	}
	return "postgres://postgres@127.0.0.1:55437/postgres"
}

// freshStore creates an empty database, applies the orchestrator migrations and returns the store.
func freshStore(t testing.TB) *store.Store {
	t.Helper()
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, adminURL())
	if err != nil {
		t.Skipf("没有 Postgres（INV_DATABASE_URL）：%v", err)
	}
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	name := "inv_orch_" + hex.EncodeToString(b)
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	_ = admin.Close(ctx)
	u, _ := url.Parse(adminURL())
	u.Path = "/" + name
	st, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	_, file, _, _ := runtime.Caller(0)
	if err := st.Migrate(ctx, filepath.Join(filepath.Dir(file), "..", "..", "migrations")); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		st.DB.Close()
		if a, err := pgx.Connect(context.Background(), adminURL()); err == nil {
			_, _ = a.Exec(context.Background(), "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
			_ = a.Close(context.Background())
		}
	})
	return st
}

// ---------- fake sync: only what the non-project lifecycle calls ----------

type fakeSync struct {
	mu        sync.Mutex
	head      map[string]int
	commits   []string // "ws@rev"
	transfers int
}

var revPath = regexp.MustCompile(`^/v1/sync/workspaces/([^/]+)/revisions(?:/(latest|\d+))?$`)

func (f *fakeSync) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("content-type", "application/json")
	p := r.URL.EscapedPath()
	switch {
	case strings.HasSuffix(p, "/blobs/missing"):
		_, _ = w.Write([]byte(`{"missing":[]}`))
	case strings.HasPrefix(p, "/v1/sync/blobs/"):
		_, _ = w.Write([]byte(`{}`))
	case strings.HasPrefix(p, "/v1/leases/"):
		if strings.HasSuffix(p, "/transfer") {
			f.transfers++
		}
		_, _ = w.Write([]byte(`{"resource":"workspace:x","generation":1,"holder":{},"state":"held"}`))
	case strings.Contains(p, "/streams/"):
		if r.Method == "GET" {
			_, _ = w.Write([]byte(`{"length":0}`))
		} else {
			_, _ = w.Write([]byte(`{}`))
		}
	default:
		m := revPath.FindStringSubmatch(p)
		if m == nil {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		ws, _ := url.PathUnescape(m[1])
		if r.Method == "POST" {
			var b struct {
				Parent int `json:"parent"`
			}
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b.Parent != f.head[ws] {
				w.WriteHeader(409)
				_, _ = fmt.Fprintf(w, `{"error":"revision_conflict","message":"parent %d head %d"}`, b.Parent, f.head[ws])
				return
			}
			f.head[ws]++
			f.commits = append(f.commits, fmt.Sprintf("%s@%d", ws, f.head[ws]))
			_, _ = fmt.Fprintf(w, `{"workspace_id":%q,"revision":%d,"parent":%d,"entries":[]}`, ws, f.head[ws], b.Parent)
			return
		}
		n := f.head[ws]
		if m[2] != "latest" && m[2] != "" {
			n, _ = strconv.Atoi(m[2])
		}
		if n == 0 {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		_, _ = fmt.Fprintf(w, `{"workspace_id":%q,"revision":%d,"parent":%d,"entries":[]}`, ws, n, n-1)
	}
}

// ---------- fake executor ----------

type fakeHandle struct {
	id       string
	lines    chan string
	exited   chan struct{}
	mu       sync.Mutex
	done     bool
	code     int
	late     []string      // lines the "process" flushes to stdout as it is stopped
	lateGate chan struct{} // when set, late lines are delivered only after it is closed
	stops    int
}

func (h *fakeHandle) ID() string                       { return h.id }
func (h *fakeHandle) Lines() <-chan string             { return h.lines }
func (h *fakeHandle) Send([]byte) error                { return nil }
func (h *fakeHandle) Exited() <-chan struct{}          { return h.exited }
func (h *fakeHandle) ExitCode() int                    { h.mu.Lock(); defer h.mu.Unlock(); return h.code }
func (h *fakeHandle) Freeze(ctx context.Context) error { return nil }
func (h *fakeHandle) Thaw(ctx context.Context) error   { return nil }

// Say writes one stdout line while the process runs.
func (h *fakeHandle) Say(line string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.done {
		return false
	}
	h.lines <- line
	return true
}

// Exit ends the process by itself with the given status (as if the runner exited).
func (h *fakeHandle) Exit(code int) { h.end(code) }

func (h *fakeHandle) end(code int) {
	h.mu.Lock()
	if h.done {
		h.mu.Unlock()
		return
	}
	h.done, h.code = true, code
	late, gate := h.late, h.lateGate
	close(h.exited)
	h.mu.Unlock()
	// stdout closes after the process is gone; what it flushed on the way out is still read (ctrexec: 256-line buffer
	// filled by a reader goroutine that drains the pipe after the task exits).
	go func() {
		if gate != nil {
			<-gate
		}
		for _, l := range late {
			h.lines <- l
		}
		close(h.lines)
	}()
}

func (h *fakeHandle) Stop(ctx context.Context, grace time.Duration) error {
	h.mu.Lock()
	h.stops++
	h.mu.Unlock()
	h.end(143)
	return nil
}

type fakeExec struct {
	mu      sync.Mutex
	handles map[string][]*fakeHandle // task id → handles of its runs, in order
	onRun   func(h *fakeHandle)
}

func (e *fakeExec) Run(ctx context.Context, s executor.RunSpec) (executor.Handle, error) {
	if s.BeforeStart != nil {
		if err := s.BeforeStart(); err != nil {
			return nil, err
		}
	}
	h := &fakeHandle{id: s.ID, lines: make(chan string, 256), exited: make(chan struct{})}
	task := s.ID[:strings.LastIndex(s.ID, "-r")]
	e.mu.Lock()
	e.handles[task] = append(e.handles[task], h)
	cb := e.onRun
	e.mu.Unlock()
	if cb != nil {
		cb(h)
	}
	return h, nil
}
func (e *fakeExec) Cleanup(ctx context.Context) error { return nil }
func (e *fakeExec) last(task string) *fakeHandle {
	e.mu.Lock()
	defer e.mu.Unlock()
	hs := e.handles[task]
	if len(hs) == 0 {
		return nil
	}
	return hs[len(hs)-1]
}

// ---------- the manager under test ----------

type rig struct {
	m      *Manager
	st     *store.Store
	ex     *fakeExec
	sync   *fakeSync
	mu     sync.Mutex
	events map[string][]spec.Event // OnEvent, per task, in callback order
}

func newRig(t testing.TB) *rig {
	t.Helper()
	st := freshStore(t)
	fs := &fakeSync{head: map[string]int{}}
	srv := httptest.NewServer(fs)
	t.Cleanup(srv.Close)
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	der, _ := x509.MarshalPKCS8PrivateKey(priv)
	iss, err := tokens.LoadIssuer(string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})))
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "oi")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	ex := &fakeExec{handles: map[string][]*fakeHandle{}}
	cfg := Config{TaskDir: filepath.Join(dir, "t"), SecretsRoot: filepath.Join(dir, "s"), Args: []string{"runner"}, StopGrace: time.Millisecond, LeaseRenew: time.Hour}
	r := &rig{st: st, ex: ex, sync: fs, events: map[string][]spec.Event{}}
	r.m = New(cfg, st, &syncclient.Client{Base: srv.URL, Token: "svc"}, ex, iss)
	r.m.OnEvent = func(e spec.Event, _ *store.Task) {
		r.mu.Lock()
		r.events[e.TaskID] = append(r.events[e.TaskID], e)
		r.mu.Unlock()
	}
	return r
}

func taskSpec(id string, wallS int) spec.TaskSpec {
	return spec.TaskSpec{
		TaskID: id, OrgID: "org_inv", OrgUserID: "u1", WorkspaceID: "ws_" + id, LeaseToken: "lt_" + id,
		Executor: spec.ExecutorRef{Kind: "cloud", Tier: "standard"}, Profile: "worker", DshVersion: "1.0.0",
		WorkspaceSource: spec.WorkspaceSource{Kind: "sync", WorkspaceID: "ws_" + id}, EnvPolicy: "strip_secrets",
		Tokens: spec.Tokens{GatewayKeyRef: "gw"}, Limits: spec.Limits{WallClockS: wallS}, DataClass: "internal",
	}
}

// storedEvents reads the task's events back from Postgres, in seq order.
func (r *rig) storedEvents(t testing.TB, task string) []spec.Event {
	t.Helper()
	evs, err := r.st.Events(context.Background(), task, 0, 10000)
	if err != nil {
		t.Fatal(err)
	}
	return evs
}

// waitFor polls cond for up to 5 s.
func waitFor(t testing.TB, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}
