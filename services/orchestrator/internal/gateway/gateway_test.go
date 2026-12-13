package gateway

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDevicePinned(t *testing.T) {
	ch := strings.Repeat("a", 64)
	const header = "X-Alcove-Device-Channel"
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(header) != ch || r.URL.Path != "/v1/messages" {
			t.Error("incorrect route")
		}
		w.WriteHeader(204)
	}))
	defer target.Close()
	u, _ := url.Parse(target.URL)
	dir, err := os.MkdirTemp("/tmp", "org")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "sock")
	if g, e := StartSession(socket, "task", Upstreams{"gatehouse": u}, true, ch); e == nil {
		g.Close()
		t.Fatal("missing organization gateway")
	}
	g, e := StartSession(socket, "task", Upstreams{"gatehouse": nil, "organization": u}, true, ch)
	if e != nil {
		t.Fatal(e)
	}
	defer g.Close()
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return net.Dial("unix", socket) }}}
	defer client.CloseIdleConnections()
	for prefix, want := range map[string]int{"gatehouse": 204, "organization": 403} {
		r, _ := http.NewRequest("POST", "http://sandbox/"+prefix+"/v1/messages", nil)
		r.Header.Set(header, "overwrite")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Fatal(res.StatusCode)
		}
	}
}
