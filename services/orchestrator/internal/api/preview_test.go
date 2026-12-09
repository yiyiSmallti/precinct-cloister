package api

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/orch"
)

func TestServePreviewUnixSocket(t *testing.T) {
	dir := t.TempDir()
	sockPath := filepath.Join(dir, "preview.sock")

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	var seenPath, seenQuery, seenAuth, seenCookie string
	sandboxSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			seenPath = r.URL.Path
			seenQuery = r.URL.RawQuery
			seenAuth = r.Header.Get("Authorization")
			seenCookie = r.Header.Get("Cookie")
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("hello-from-sandbox"))
		}),
	}
	go func() { _ = sandboxSrv.Serve(ln) }()
	defer sandboxSrv.Close()

	m := orch.New(orch.Config{}, nil, nil, nil, nil)
	m.RegisterPreviewSocketForTest("task_1", dir)

	a := &API{M: m, ServiceToken: "svc-secret"}
	ts := httptest.NewServer(a.Handler())
	defer ts.Close()

	req, _ := http.NewRequest("GET", ts.URL+"/internal/v1/tasks/task_1/preview/app/page?a=1&b=2", nil)
	req.Header.Set("Authorization", "Bearer svc-secret")
	req.Header.Set("Cookie", "sso_session_id=tok123")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || string(body) != "hello-from-sandbox" {
		t.Fatalf("unexpected status=%d body=%q", resp.StatusCode, string(body))
	}
	if seenPath != "/app/page" || seenQuery != "a=1&b=2" {
		t.Fatalf("unexpected forwarded path=%q query=%q", seenPath, seenQuery)
	}
	if seenAuth != "" {
		t.Fatalf("internal service Authorization leaked into sandbox: %q", seenAuth)
	}
	if seenCookie != "sso_session_id=tok123" {
		t.Fatalf("cookie not forwarded: %q", seenCookie)
	}

	// Missing socket returns 503.
	_ = os.Remove(sockPath)
	req2, _ := http.NewRequest("GET", ts.URL+"/internal/v1/tasks/task_1/preview/", nil)
	req2.Header.Set("Authorization", "Bearer svc-secret")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("do request2: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != 503 {
		t.Fatalf("expected 503 when preview.sock absent, got %d", resp2.StatusCode)
	}

	// Unknown/stopped task returns 404.
	req3, _ := http.NewRequest("GET", ts.URL+"/internal/v1/tasks/task_unknown/preview/", nil)
	req3.Header.Set("Authorization", "Bearer svc-secret")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("do request3: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != 404 {
		t.Fatalf("expected 404 for unknown task, got %d", resp3.StatusCode)
	}
}
