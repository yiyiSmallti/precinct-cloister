package workspace

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
)

// Against a running sync (e2e/bench.ts sets these): a revision's files materialized, and a fresh tree written back.
func benchSync(b *testing.B) (*syncclient.Client, string, string, int) {
	url, tok, user, ws := os.Getenv("CLOISTER_BENCH_SYNC_URL"), os.Getenv("CLOISTER_BENCH_SERVICE_TOKEN"), os.Getenv("CLOISTER_BENCH_USER"), os.Getenv("CLOISTER_BENCH_WS")
	rev, _ := strconv.Atoi(os.Getenv("CLOISTER_BENCH_REV"))
	if url == "" || tok == "" || user == "" || ws == "" || rev == 0 {
		b.Skip("CLOISTER_BENCH_SYNC_URL, _SERVICE_TOKEN, _USER, _WS and _REV name a running sync and a revision")
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConnsPerHost = 16
	return &syncclient.Client{Base: url, Token: tok, HTTP: &http.Client{Transport: tr}}, user, ws, rev
}

func BenchmarkMaterializeSync(b *testing.B) {
	c, user, ws, rev := benchSync(b)
	for i := 0; i < b.N; i++ {
		if _, err := Materialize(context.Background(), c, user, ws, rev, filepath.Join(b.TempDir(), "ws")); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkArchiveSync(b *testing.B) {
	c, user, _, _ := benchSync(b)
	n, _ := strconv.Atoi(os.Getenv("CLOISTER_BENCH_FILES"))
	if n == 0 {
		n = 200
	}
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		dir := filepath.Join(b.TempDir(), "ws")
		for k := 0; k < n; k++ {
			buf := make([]byte, 512)
			_, _ = rand.Read(buf)
			p := filepath.Join(dir, fmt.Sprintf("d%d", k%10), fmt.Sprintf("f%d", k))
			_ = os.MkdirAll(filepath.Dir(p), 0o755)
			_ = os.WriteFile(p, buf, 0o644)
		}
		b.StartTimer()
		if _, err := Archive(context.Background(), c, user, dir); err != nil {
			b.Fatal(err)
		}
	}
}
