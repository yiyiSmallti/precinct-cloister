// Property test for the daily runner manager's Ensure and Stop (daily.go), with a stand-in executor whose sandbox
// start can be held open, so a stop can arrive while a runner is still starting. Everything else is the real
// Manager: token files, the gateway and daily-host sockets, teardown.
// Fix covered (docs/property-tests.md):
//
//	B36 Stop did not take the per-user lock Ensure holds while it starts a runner, so a stop that arrived during a
//	    start found no runner and returned, and the runner that then came up kept running for a bot that had moved
//	    to a device
package daily

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"os"
	"sync"
	"testing"
	"time"

	"pgregory.net/rapid"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/gateway"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
)

type fakeHandle struct {
	id      string
	lines   chan string
	exited  chan struct{}
	once    sync.Once
	stopped bool
	mu      sync.Mutex
}

func (h *fakeHandle) ID() string                     { return h.id }
func (h *fakeHandle) Lines() <-chan string           { return h.lines }
func (h *fakeHandle) Send([]byte) error              { return nil }
func (h *fakeHandle) Exited() <-chan struct{}        { return h.exited }
func (h *fakeHandle) ExitCode() int                  { return 0 }
func (h *fakeHandle) Freeze(context.Context) error   { return nil }
func (h *fakeHandle) Thaw(context.Context) error     { return nil }
func (h *fakeHandle) Snapshot(context.Context) error { return nil }
func (h *fakeHandle) Stop(context.Context, time.Duration) error {
	h.mu.Lock()
	h.stopped = true
	h.mu.Unlock()
	h.once.Do(func() { close(h.lines); close(h.exited) })
	return nil
}
func (h *fakeHandle) isStopped() bool { h.mu.Lock(); defer h.mu.Unlock(); return h.stopped }

// fakeExecutor starts a sandbox when the test lets it: Run reports that it began, then waits for release.
type fakeExecutor struct {
	began   chan struct{}
	release chan struct{}
	mu      sync.Mutex
	handles []*fakeHandle
}

func (e *fakeExecutor) Run(ctx context.Context, s executor.RunSpec) (executor.Handle, error) {
	e.began <- struct{}{}
	<-e.release
	h := &fakeHandle{id: s.ID, lines: make(chan string), exited: make(chan struct{})}
	e.mu.Lock()
	e.handles = append(e.handles, h)
	e.mu.Unlock()
	return h, nil
}
func (e *fakeExecutor) Cleanup(context.Context) error { return nil }

func testIssuer(t *testing.T) *tokens.Issuer {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	iss, err := tokens.LoadIssuer(string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})))
	if err != nil {
		t.Fatal(err)
	}
	return iss
}

// running says whether the user has a runner that was not stopped, once a stopped one has been torn down.
func running(t *rapid.T, m *Manager, user string) bool {
	deadline := time.Now().Add(5 * time.Second)
	for {
		r := m.get(user)
		if r == nil {
			return false
		}
		if !r.h.(*fakeHandle).isStopped() {
			return true
		}
		if time.Now().After(deadline) {
			t.Fatalf("a stopped runner of %s was never torn down", user)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStopWaitsForAStartingRunnerProp(t *testing.T) {
	iss := testIssuer(t)
	rapid.Check(t, func(rt *rapid.T) {
		dir, err := os.MkdirTemp("", "daily-prop-")
		if err != nil {
			rt.Fatal(err)
		}
		defer os.RemoveAll(dir)
		ex := &fakeExecutor{began: make(chan struct{}), release: make(chan struct{})}
		m := New(Config{BotDir: dir + "/bot", RunDir: dir + "/run", SecretsRoot: dir + "/sec", UID: uint32(os.Getuid()), GID: uint32(os.Getgid()),
			Upstreams: gateway.Upstreams{}, HostAddr: "127.0.0.1:1", HostKey: "k", StopGrace: 0, LeaseRenew: time.Hour}, ex, iss, nil)
		user := "u1"
		// ensure: a start that completes; stop: a stop with nothing starting; stopWhileStarting: a stop that arrives while
		// a start is under way (the sandbox comes up only after the stop was sent).
		ops := rapid.SliceOfN(rapid.SampledFrom([]string{"ensure", "stop", "stopWhileStarting"}), 1, 6).Draw(rt, "ops")
		want := false
		for i, op := range ops {
			switch op {
			case "stop":
				if err := m.Stop(context.Background(), user); err != nil {
					rt.Fatal(err)
				}
				want = false
			case "ensure", "stopWhileStarting":
				starting := m.get(user) == nil
				done := make(chan error, 1)
				go func() { _, err := m.Ensure(context.Background(), user, "org1", "1.0.0", ""); done <- err }()
				stopped := make(chan error, 1)
				if starting {
					<-ex.began
					if op == "stopWhileStarting" {
						go func() { stopped <- m.Stop(context.Background(), user) }()
						time.Sleep(20 * time.Millisecond) // the stop is sent while the sandbox is still starting
					}
					ex.release <- struct{}{}
				}
				if err := <-done; err != nil {
					rt.Fatal(err)
				}
				if op == "stopWhileStarting" {
					if !starting {
						go func() { stopped <- m.Stop(context.Background(), user) }()
					}
					if err := <-stopped; err != nil {
						rt.Fatal(err)
					}
				}
				want = op == "ensure"
			}
			if got := running(rt, m, user); got != want {
				rt.Fatalf("after %v: runner running = %v, want %v", ops[:i+1], got, want)
			}
		}
		_ = m.Stop(context.Background(), user)
		running(rt, m, user)
	})
}
