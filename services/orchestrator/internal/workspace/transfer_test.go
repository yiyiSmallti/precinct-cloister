package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	mrand "math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
)

// transfer returns what a loop stopping at the first failure returns, whichever finishes first.
func TestTransferReturnsTheFirstFailureInOrder(t *testing.T) {
	for round := 0; round < 200; round++ {
		n := 1 + mrand.Intn(40)
		fail := map[int]bool{}
		for i := 0; i < n; i++ {
			if mrand.Intn(6) == 0 {
				fail[i] = true
			}
		}
		do := func(i int) error {
			time.Sleep(time.Duration(mrand.Intn(200)) * time.Microsecond)
			if fail[i] {
				return fmt.Errorf("item %d", i)
			}
			return nil
		}
		want := transfer(n, false, do)
		got := transfer(n, true, do)
		if fmt.Sprint(want) != fmt.Sprint(got) {
			t.Fatalf("n=%d fail=%v: serial %v, parallel %v", n, fail, want, got)
		}
	}
}

func TestIndependent(t *testing.T) {
	for _, c := range []struct {
		dests []string
		want  bool
	}{
		{[]string{"/w/a", "/w/b/c", "/w/b/d"}, true},
		{[]string{"/w/a", "/w/a"}, false},
		{[]string{"/w/a", "/w/a/b"}, false},
		{[]string{"/w/a/b/c", "/w/a"}, false},
	} {
		if got := independent(c.dests); got != c.want {
			t.Errorf("independent(%v) = %v", c.dests, got)
		}
	}
}

// fakeSync serves blobs the way services/sync does (GET/PUT /v1/sync/blobs/<sha>, POST .../missing).
type fakeSync struct {
	mu    sync.Mutex
	blobs map[string][]byte
	gets  int
}

func (f *fakeSync) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/v1/sync/blobs/")
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case r.Method == "GET":
		f.gets++
		b, ok := f.blobs[name]
		if !ok {
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":"not_found","message":"blob not found"}`))
			return
		}
		_, _ = w.Write(b)
	case r.Method == "PUT":
		b, _ := io.ReadAll(r.Body)
		f.blobs[name] = b
	default:
		w.WriteHeader(400)
	}
}

func sha(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func TestMaterializeWritesEveryFileAndReportsTheFirstFailure(t *testing.T) {
	fs := &fakeSync{blobs: map[string][]byte{}}
	srv := httptest.NewServer(fs)
	defer srv.Close()
	c := &syncclient.Client{Base: srv.URL, Token: "t"}
	var entries []syncclient.Entry
	for i := 0; i < 300; i++ {
		b := []byte(fmt.Sprintf("file %d", i))
		fs.blobs[sha(b)] = b
		mode := 0o600 + i%2*0o100
		entries = append(entries, syncclient.Entry{Path: fmt.Sprintf("d%d/f%d.txt", i%7, i), Sha256: sha(b), Size: int64(len(b)), Mode: &mode})
	}
	dir := filepath.Join(t.TempDir(), "ws")
	if err := MaterializeEntries(context.Background(), c, "u", entries, dir); err != nil {
		t.Fatal(err)
	}
	for i, e := range entries {
		got, err := os.ReadFile(filepath.Join(dir, e.Path))
		if err != nil || string(got) != fmt.Sprintf("file %d", i) {
			t.Fatalf("%s: %q %v", e.Path, got, err)
		}
		if st, _ := os.Stat(filepath.Join(dir, e.Path)); st.Mode().Perm() != os.FileMode(*e.Mode) {
			t.Fatalf("%s: mode %v", e.Path, st.Mode())
		}
	}
	// Two missing blobs: the earlier one in the manifest is the error, as when the files were fetched one by one.
	bad := append([]syncclient.Entry{}, entries...)
	bad[40].Sha256 = strings.Repeat("a", 64)
	bad[250].Sha256 = strings.Repeat("b", 64)
	err := MaterializeEntries(context.Background(), c, "u", bad, filepath.Join(t.TempDir(), "ws"))
	var api *syncclient.APIError
	if err == nil || !strings.HasPrefix(err.Error(), bad[40].Path+": ") || !errors.As(err, &api) || api.Status != 404 {
		t.Fatalf("want the error of %s, got %v", bad[40].Path, err)
	}
	// A bad path: refused, after the downloads before it (and none after it).
	esc := append([]syncclient.Entry{}, entries[:10]...)
	esc = append(esc, syncclient.Entry{Path: "x\x00y", Sha256: entries[0].Sha256}, entries[10])
	fs.gets = 0
	if err := MaterializeEntries(context.Background(), c, "u", esc, filepath.Join(t.TempDir(), "ws")); err == nil || !strings.Contains(err.Error(), "bad path") || fs.gets != 10 {
		t.Fatalf("want the bad path refused after 10 downloads, got %v after %d", err, fs.gets)
	}
}
