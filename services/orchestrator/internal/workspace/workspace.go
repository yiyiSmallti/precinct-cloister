// Package workspace moves a workspace between sync storage and a task's local directory:
// materialize a revision before the container starts, and write the directory back as a new revision
// (plus the dsh session files) when the task pauses or ends.
package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
)

// safeJoin resolves a manifest path under root, refusing anything that would escape it.
func safeJoin(root, p string) (string, error) {
	clean := path.Clean("/" + p)
	if clean == "/" || strings.Contains(p, "\x00") {
		return "", fmt.Errorf("bad path %q", p)
	}
	full := filepath.Join(root, filepath.FromSlash(clean))
	if !strings.HasPrefix(full, filepath.Clean(root)+string(filepath.Separator)) {
		return "", fmt.Errorf("path %q escapes the workspace", p)
	}
	return full, nil
}

// stage makes a download staging directory next to root (same file system, outside the tree being
// written), so temporary names can never collide with manifest entries.
func stage(root string) (string, func(), error) {
	d, err := os.MkdirTemp(filepath.Dir(filepath.Clean(root)), ".fetch-")
	if err != nil {
		return "", nil, err
	}
	return d, func() { os.RemoveAll(d) }, nil
}

// fetch writes blob sha to file dest, verifying the digest. The download goes to a temporary file in
// stageDir first and is renamed into place.
func fetch(ctx context.Context, c *syncclient.Client, user, sha, dest, stageDir string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(stageDir, "blob-")
	if err != nil {
		return err
	}
	tmp := f.Name()
	err = download(ctx, c, user, sha, f)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	return os.Rename(tmp, dest)
}

func download(ctx context.Context, c *syncclient.Client, user, sha string, dest io.Writer) error {
	h := sha256.New()
	if err := c.GetBlob(ctx, user, sha, io.MultiWriter(dest, h)); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != sha {
		return fmt.Errorf("blob %s: digest mismatch", sha)
	}
	return nil
}

// Materialize writes revision n of workspace ws into dir (which should be empty). n = 0 leaves it empty.
func Materialize(ctx context.Context, c *syncclient.Client, user, ws string, n int, dir string) (*syncclient.Revision, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	if n == 0 {
		return &syncclient.Revision{WorkspaceID: ws}, nil
	}
	rev, err := c.Revision(ctx, user, ws, n)
	if err != nil {
		return nil, err
	}
	return rev, MaterializeEntries(ctx, c, user, rev.Entries, dir)
}

// MaterializeEntries restores a full manifest into an empty directory.
func MaterializeEntries(ctx context.Context, c *syncclient.Client, user string, entries []syncclient.Entry, dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	sd, done, err := stage(dir)
	if err != nil {
		return err
	}
	defer done()
	for _, e := range entries {
		dest, err := safeJoin(dir, e.Path)
		if err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if e.Mode != nil {
			mode = os.FileMode(*e.Mode) & 0o777
		}
		if err := fetch(ctx, c, user, e.Sha256, dest, sd, mode); err != nil {
			return fmt.Errorf("%s: %w", e.Path, err)
		}
	}
	return nil
}

type localFile struct {
	rel, abs string
	sha      string
	size     int64
	mode     int
}

// scan hashes every regular file under dir. Symlinks and special files are skipped: they are not part
// of a workspace manifest, and following a symlink could read outside the sandbox's directory.
func scan(dir string) ([]localFile, error) {
	var out []localFile
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		h := sha256.New()
		_, err = io.Copy(h, f)
		f.Close()
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		out = append(out, localFile{rel: filepath.ToSlash(rel), abs: p, sha: hex.EncodeToString(h.Sum(nil)), size: info.Size(), mode: int(info.Mode().Perm())})
		return nil
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rel < out[j].rel })
	return out, err
}

// upload sends the blobs sync does not have yet.
func upload(ctx context.Context, c *syncclient.Client, user string, files []localFile, open func(string) (*os.File, error)) error {
	shas := make([]string, 0, len(files))
	seen := map[string]bool{}
	for _, f := range files {
		if !seen[f.sha] {
			seen[f.sha] = true
			shas = append(shas, f.sha)
		}
	}
	missing := map[string]bool{}
	for i := 0; i < len(shas); i += 1000 {
		m, err := c.Missing(ctx, user, shas[i:min(i+1000, len(shas))])
		if err != nil {
			return err
		}
		for _, s := range m {
			missing[s] = true
		}
	}
	for _, f := range files {
		if !missing[f.sha] {
			continue
		}
		fh, err := open(f.abs)
		if err != nil {
			return err
		}
		err = c.PutBlob(ctx, user, f.sha, fh)
		fh.Close()
		if err != nil {
			return fmt.Errorf("%s: %w", f.rel, err)
		}
		delete(missing, f.sha)
	}
	return nil
}

// Commit writes dir back as the revision after parent, holding leaseToken. Unchanged content is not re-sent.
func Commit(ctx context.Context, c *syncclient.Client, user, ws, leaseToken string, parent int, dir string) (*syncclient.Revision, error) {
	entries, err := Archive(ctx, c, user, dir)
	if err != nil {
		return nil, err
	}
	return c.Commit(ctx, user, ws, leaseToken, parent, entries)
}

// Archive collects the manifest and its blobs without advancing a workspace.
func Archive(ctx context.Context, c *syncclient.Client, user, dir string) ([]syncclient.Entry, error) {
	files, err := scan(dir)
	if err != nil {
		return nil, err
	}
	if err := upload(ctx, c, user, files, os.Open); err != nil {
		return nil, err
	}
	entries := make([]syncclient.Entry, 0, len(files))
	for _, f := range files {
		entries = append(entries, syncclient.Entry{Path: f.rel, Sha256: f.sha, Size: f.size, Mode: &f.mode})
	}
	return entries, nil
}

// SaveSessions uploads <home>/sessions/*.jsonl as blobs (for resume) and appends their new bytes to the
// workspace's session streams sessions/<name> (so devices can pull the conversation back).
func SaveSessions(ctx context.Context, c *syncclient.Client, user, ws, leaseToken, home string) ([]spec.FileRef, error) {
	dir := filepath.Join(home, "sessions")
	files, err := scan(dir)
	if err != nil {
		return nil, err
	}
	var jsonl []localFile
	for _, f := range files {
		if strings.HasSuffix(f.rel, ".jsonl") && !strings.Contains(f.rel, "/") {
			jsonl = append(jsonl, f)
		}
	}
	if err := upload(ctx, c, user, jsonl, os.Open); err != nil {
		return nil, err
	}
	refs := make([]spec.FileRef, 0, len(jsonl))
	for _, f := range jsonl {
		refs = append(refs, spec.FileRef{Path: "sessions/" + f.rel, Sha256: f.sha, Size: f.size})
		if ws == "" {
			continue // project sessions belong to the worker and have no shared workspace stream
		}
		if err := appendStream(ctx, c, user, ws, leaseToken, "sessions/"+f.rel, f.abs, f.size); err != nil {
			return nil, err
		}
	}
	return refs, nil
}

const segmentMax = 4 << 20

// appendStream sends the bytes of file beyond the stream's current length, in segments of at most 4 MiB.
// A session file only grows, so the stream's length is the offset where new bytes start.
func appendStream(ctx context.Context, c *syncclient.Client, user, ws, leaseToken, stream, file string, size int64) error {
	info, err := c.Stream(ctx, user, ws, stream)
	if err != nil {
		return err
	}
	if info.Length >= size {
		return nil
	}
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	buf := make([]byte, segmentMax)
	for off := info.Length; off < size; {
		n, err := f.ReadAt(buf[:min(int64(segmentMax), size-off)], off)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if n == 0 {
			break
		}
		if err := c.Append(ctx, user, ws, stream, leaseToken, off, buf[:n]); err != nil {
			return err
		}
		off += int64(n)
	}
	return nil
}

// RestoreSessions writes saved session files back under home.
func RestoreSessions(ctx context.Context, c *syncclient.Client, user string, refs []spec.FileRef, home string) error {
	sd, done, err := stage(home)
	if err != nil {
		return err
	}
	defer done()
	for _, r := range refs {
		dest, err := safeJoin(home, r.Path)
		if err != nil {
			return err
		}
		if err := fetch(ctx, c, user, r.Sha256, dest, sd, 0o644); err != nil {
			return fmt.Errorf("%s: %w", r.Path, err)
		}
	}
	return nil
}
