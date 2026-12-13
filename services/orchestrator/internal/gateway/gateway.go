// Package gateway gives each sandbox its only way out: an HTTP reverse proxy on a unix socket mounted
// into the container. The container has its own network namespace with no interfaces besides loopback,
// so Gatehouse and the Cloister API — reachable as /gatehouse/… and /cloister/… on the socket — are
// the only services it can talk to (SPEC 3.4: network only lets Gatehouse and the Cloister API through).
// The proxy adds the task id for attribution and never adds credentials: the sandbox presents its own
// short-lived tokens.
package gateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

type Upstreams map[string]*url.URL // path prefix (e.g. "gatehouse") → base URL

type Gateway struct {
	srv *http.Server
	ln  net.Listener
}

// Start listens on socketPath and proxies /<prefix>/rest to upstream[prefix]/rest.
func Start(socketPath, taskID string, up Upstreams) (*Gateway, error) {
	return StartSession(socketPath, taskID, up, false, "")
}

// StartSession pins the destination at launch. The sandbox cannot pick another
// user's device or access the secondary upstream as a proxy prefix.
func StartSession(socketPath, taskID string, up Upstreams, org bool, channel string) (*Gateway, error) {
	if org && up["organization"] == nil {
		return nil, errors.New("organization gateway is not configured")
	}
	_ = os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, err
	}
	// The container runs as root inside its own user view; the socket must be connectable from there.
	if err := os.Chmod(socketPath, 0o666); err != nil {
		ln.Close()
		return nil, err
	}
	proxies := map[string]*httputil.ReverseProxy{}
	for prefix, target := range up {
		if prefix == "organization" {
			continue
		}
		t := target
		if org && prefix == "gatehouse" {
			t = up["organization"]
		}
		proxies[prefix] = &httputil.ReverseProxy{
			Rewrite: func(r *httputil.ProxyRequest) {
				r.SetURL(t)
				r.Out.URL.Path = strings.TrimSuffix(t.Path, "/") + "/" + strings.SplitN(strings.TrimPrefix(r.In.URL.Path, "/"), "/", 2)[1]
				r.Out.URL.RawPath = ""
				r.Out.Header.Set("X-Cloister-Task", taskID)
				r.Out.Header.Del("X-Alcove-Device-Channel")
				if prefix == "gatehouse" && channel != "" {
					r.Out.Header.Set("X-Alcove-Device-Channel", channel)
				}
				if prefix == "gatehouse" && r.Out.Header.Get("X-Gatehouse-Session") == "" {
					r.Out.Header.Set("X-Gatehouse-Session", taskID)
				}
				r.Out.Header.Del("X-Forwarded-For")
			},
		}
	}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)
		p, ok := proxies[parts[0]]
		if !ok || len(parts) < 2 || parts[0] == "project" {
			http.Error(w, `{"error":"forbidden","message":"only /gatehouse/ and /cloister/ are reachable from a sandbox"}`, http.StatusForbidden)
			return
		}
		if parts[0] == "cloister" && (strings.HasPrefix(parts[1], "cloister/git/") || strings.HasPrefix(parts[1], "v1/projects/")) {
			if project := proxies["project"]; project != nil {
				p = project
			}
		}
		p.ServeHTTP(w, r)
	})
	g := &Gateway{srv: &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}, ln: ln}
	go func() {
		if err := g.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			_ = err
		}
	}()
	return g, nil
}

func (g *Gateway) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return g.srv.Shutdown(ctx)
}
