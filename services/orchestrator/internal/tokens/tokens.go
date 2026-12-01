// Package tokens issues the short-lived credentials a sandbox gets (SPEC 3.1): business_token per scope
// (TTL ≤ 1 h) and the task's gateway token. Both are EdDSA JWTs signed with the orchestrator's key;
// consumers (org-tools API, Gatehouse via Resolve) verify them with the public key.
// The sandbox never sees anything long-lived: tokens live in files on a tmpfs, not in the environment,
// and are rewritten before they expire.
package tokens

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// MaxTTL caps every token handed to a sandbox.
const MaxTTL = time.Hour

type Claims struct {
	Iss          string `json:"iss"`
	Sub          string `json:"sub"` // org_user_id
	OrgID        string `json:"org_id"`
	TaskID       string `json:"task_id"`
	ProjectID    string `json:"project_id,omitempty"`
	IssueID      string `json:"issue_id,omitempty"`
	AssignmentID string `json:"assignment_id,omitempty"`
	Generation   int    `json:"generation,omitempty"`
	Run          int    `json:"run,omitempty"`
	Scope        string `json:"scope"`
	Iat          int64  `json:"iat"`
	Exp          int64  `json:"exp"`
	Jti          string `json:"jti"`
}

type Issuer struct {
	key ed25519.PrivateKey
	Pub ed25519.PublicKey
	Now func() time.Time
}

// LoadIssuer reads an Ed25519 private key (PKCS#8 PEM).
func LoadIssuer(pemText string) (*Issuer, error) {
	b, _ := pem.Decode([]byte(pemText))
	if b == nil {
		return nil, errors.New("business token key: no PEM block")
	}
	k, err := x509.ParsePKCS8PrivateKey(b.Bytes)
	if err != nil {
		return nil, err
	}
	ek, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("business token key must be Ed25519")
	}
	return &Issuer{key: ek, Pub: ek.Public().(ed25519.PublicKey), Now: time.Now}, nil
}

var b64 = base64.RawURLEncoding

func (i *Issuer) Issue(c Claims, ttl time.Duration) (string, time.Time) {
	if ttl <= 0 || ttl > MaxTTL {
		ttl = MaxTTL
	}
	now := i.Now()
	exp := now.Add(ttl)
	c.Iss, c.Iat, c.Exp = "cloister-orchestrator", now.Unix(), exp.Unix()
	jti := make([]byte, 10)
	_, _ = rand.Read(jti)
	c.Jti = "jti_" + hex.EncodeToString(jti)
	head := b64.EncodeToString([]byte(`{"alg":"EdDSA","typ":"JWT"}`))
	body, _ := json.Marshal(c)
	signing := head + "." + b64.EncodeToString(body)
	return signing + "." + b64.EncodeToString(ed25519.Sign(i.key, []byte(signing))), exp
}

// Verify checks a token's signature and expiry. Used by tests and by consumers in Go.
func Verify(pub ed25519.PublicKey, tok string, now time.Time) (*Claims, error) {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed token")
	}
	sig, err := b64.DecodeString(parts[2])
	if err != nil || !ed25519.Verify(pub, []byte(parts[0]+"."+parts[1]), sig) {
		return nil, errors.New("bad signature")
	}
	raw, err := b64.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var c Claims
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, err
	}
	if now.Unix() >= c.Exp {
		return nil, errors.New("token expired")
	}
	return &c, nil
}

var unsafeChars = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// FileName is where a scope's token is written inside the secrets directory, e.g. docs.read:finance →
// business/docs.read_finance.token. Wrappers (gh, lark-cli, cloister-cli) read it from there.
func FileName(scope string) string {
	return filepath.Join("business", unsafeChars.ReplaceAllString(scope, "_")+".token")
}

// WriteFile atomically replaces dir/name with content, readable only by its owner and group.
func WriteFile(dir, name, content string) error {
	full := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
		return err
	}
	tmp := full + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o440); err != nil {
		return fmt.Errorf("write %s: %w", name, err)
	}
	return os.Rename(tmp, full)
}

// Item is one token file a run keeps fresh: the gateway token or a business token for one scope.
type Item struct {
	Scope, File string
	TTL         time.Duration
}

// Keep issues each item into dir (root-owned, readable by gid) and rewrites it at 80% of the lifetime actually
// encoded in the token (exp is whole seconds), so a reader never finds an expired token, until ctx ends.
func Keep(ctx context.Context, iss *Issuer, dir string, gid int, base Claims, items []Item, logf func(string, ...any)) error {
	write := func(it Item) (time.Duration, error) {
		now := time.Now()
		c := base
		c.Scope = it.Scope
		tok, exp := iss.Issue(c, it.TTL)
		next := time.Unix(exp.Unix(), 0).Sub(now) * 8 / 10
		if next < 100*time.Millisecond {
			next = 100 * time.Millisecond
		}
		if err := WriteFile(dir, it.File, tok+"\n"); err != nil {
			return time.Second, err
		}
		full := filepath.Join(dir, it.File)
		_ = os.Chown(filepath.Dir(full), 0, gid)
		return next, os.Chown(full, 0, gid)
	}
	for _, it := range items {
		next, err := write(it)
		if err != nil {
			return err
		}
		go func(it Item, next time.Duration) {
			for {
				select {
				case <-ctx.Done():
					return
				case <-time.After(next):
					var err error
					if next, err = write(it); err != nil {
						logf("refresh %s: %v", it.Scope, err)
					}
				}
			}
		}(it, next)
	}
	return nil
}
