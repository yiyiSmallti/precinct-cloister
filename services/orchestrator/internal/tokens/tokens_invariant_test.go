package tokens

// INV-O6 令牌：签发的 TTL 不超过 MaxTTL（≤0 也按 MaxTTL）；Verify 往返；到期边界 now.Unix() >= exp 拒绝。
// 运行：cd services/orchestrator && go test -run Invariant -count=1 ./internal/tokens/

import (
	"crypto/ed25519"
	crand "crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"math/rand/v2"
	"testing"
	"time"
)

func issuer(t *testing.T) *Issuer {
	_, priv, _ := ed25519.GenerateKey(crand.Reader)
	der, _ := x509.MarshalPKCS8PrivateKey(priv)
	iss, err := LoadIssuer(string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})))
	if err != nil {
		t.Fatal(err)
	}
	return iss
}

func TestInvariantTokenTTLAndBoundary(t *testing.T) {
	iss := issuer(t)
	rng := rand.New(rand.NewPCG(1, 2))
	for i := 0; i < 20000; i++ {
		now := time.Unix(1_700_000_000+rng.Int64N(1e8), rng.Int64N(1e9))
		iss.Now = func() time.Time { return now }
		ttl := time.Duration(rng.Int64N(int64(3*time.Hour))) - time.Minute
		tok, exp := iss.Issue(Claims{Sub: "u1", OrgID: "o", TaskID: "t", Scope: "gateway"}, ttl)
		want := ttl
		if ttl <= 0 || ttl > MaxTTL {
			want = MaxTTL
		}
		if got := exp.Sub(now); got != want || got > MaxTTL {
			t.Fatalf("ttl %v → 有效期 %v", ttl, got)
		}
		c, err := Verify(iss.Pub, tok, now)
		if exp.Unix() > now.Unix() {
			if err != nil || c.Exp != exp.Unix() || c.Iat != now.Unix() || c.Iss != "cloister-orchestrator" {
				t.Fatalf("往返失败：%v %+v", err, c)
			}
		}
		// 边界：exp 那一秒起拒绝，前一秒还接受
		if _, err := Verify(iss.Pub, tok, time.Unix(exp.Unix(), 0)); err == nil {
			t.Fatal("到期那一秒仍有效")
		}
		if exp.Unix()-1 >= now.Unix() {
			if _, err := Verify(iss.Pub, tok, time.Unix(exp.Unix()-1, 999_999_999)); err != nil {
				t.Fatalf("到期前一刻被拒：%v", err)
			}
		}
	}
}

// INV-O7 业务令牌文件名：只含安全字符、都在 business/ 下，不会与 gateway.token 重名；
// validate() 拒绝映射到同一文件的两个 scope（这里只验证 FileName 本身的性质；validate 的拒绝见 orch 包）。
func TestInvariantFileName(t *testing.T) {
	rng := rand.New(rand.NewPCG(3, 4))
	alpha := []byte("abcdefgXYZ019._-:/\\ é\x00")
	for i := 0; i < 20000; i++ {
		n := 1 + rng.IntN(12)
		b := make([]byte, n)
		for j := range b {
			b[j] = alpha[rng.IntN(len(alpha))]
		}
		f := FileName(string(b))
		if len(f) < len("business/x.token") || f[:9] != "business/" || f[len(f)-6:] != ".token" {
			t.Fatalf("%q → %q", b, f)
		}
		base := f[9 : len(f)-6]
		for _, r := range base {
			if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-') {
				t.Fatalf("%q → %q 含不安全字符", b, f)
			}
		}
	}
}
