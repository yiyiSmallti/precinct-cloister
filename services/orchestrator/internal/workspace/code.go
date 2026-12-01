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
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
)

var codeSHA = regexp.MustCompile(`^[a-f0-9]{64}$`)

func codePath(name string) bool {
	return fs.ValidPath(name) && !strings.ContainsAny(name, "\\\x00")
}

func codeLink(name, target string) bool {
	if target == "" || path.IsAbs(target) || !utf8.ValidString(target) || strings.ContainsAny(target, "\\\x00") {
		return false
	}
	resolved := path.Clean(path.Join(path.Dir(name), target))
	return resolved != ".." && !strings.HasPrefix(resolved, "../")
}

// ArchiveCode captures the stopped sandbox's complete worktree, including Git internals.
func ArchiveCode(ctx context.Context, c *syncclient.Client, dir string) ([]spec.CodeWorkspaceEntry, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	entries := make([]spec.CodeWorkspaceEntry, 0)
	var files []localFile
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !codePath(name) {
			return fmt.Errorf("invalid code snapshot path %q", name)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		entry := spec.CodeWorkspaceEntry{Path: name, Mode: uint32(info.Mode().Perm())}
		switch {
		case d.IsDir():
			entry.Kind = "directory"
		case info.Mode().IsRegular():
			entry.Kind = "file"
			f, err := root.Open(name)
			if err != nil {
				return err
			}
			h := sha256.New()
			n, err := io.Copy(h, f)
			if err := errors.Join(err, f.Close()); err != nil {
				return err
			}
			entry.SHA256, entry.Size = hex.EncodeToString(h.Sum(nil)), n
			files = append(files, localFile{rel: name, abs: name, sha: entry.SHA256})
		case info.Mode()&fs.ModeSymlink != 0:
			entry.Kind = "symlink"
			entry.Target, err = root.Readlink(name)
			if err != nil {
				return err
			}
			if !codeLink(name, entry.Target) {
				return fmt.Errorf("unsafe code snapshot symlink %q", name)
			}
		default:
			return fmt.Errorf("unsupported code snapshot file type at %q", name)
		}
		entries = append(entries, entry)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := upload(ctx, c, "", files, root.Open); err != nil {
		return nil, err
	}
	return entries, nil
}

// validateCodeEntries checks the whole tree before any write. A directory must own each
// parent path, so a manifest symlink can never be used as a destination parent.
func validateCodeEntries(entries []spec.CodeWorkspaceEntry) error {
	kinds := make(map[string]string, len(entries))
	for _, e := range entries {
		if !codePath(e.Path) || kinds[e.Path] != "" || e.Mode > 0o777 {
			return fmt.Errorf("invalid code snapshot entry %q", e.Path)
		}
		switch e.Kind {
		case "file":
			if e.Path == "." || !codeSHA.MatchString(e.SHA256) || e.Size < 0 {
				return fmt.Errorf("invalid code snapshot file %q", e.Path)
			}
		case "directory":
		case "symlink":
			if e.Path == "." || !codeLink(e.Path, e.Target) {
				return fmt.Errorf("unsafe code snapshot symlink %q", e.Path)
			}
		default:
			return fmt.Errorf("invalid code snapshot entry type at %q", e.Path)
		}
		kinds[e.Path] = e.Kind
	}
	if kinds["."] != "directory" {
		return errors.New("code snapshot has no workspace root")
	}
	for _, e := range entries {
		if e.Path != "." && kinds[path.Dir(e.Path)] != "directory" {
			return fmt.Errorf("code snapshot entry %q has no directory parent", e.Path)
		}
	}
	return nil
}

// RestoreCode restores into a new directory before containerd can mount it.
func RestoreCode(ctx context.Context, c *syncclient.Client, dir string, entries []spec.CodeWorkspaceEntry) error {
	if err := validateCodeEntries(entries); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o755); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })

	var dirs, links []spec.CodeWorkspaceEntry
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		switch e.Kind {
		case "directory":
			if e.Path != "." {
				if err := root.Mkdir(e.Path, 0o700); err != nil {
					return err
				}
			}
			dirs = append(dirs, e)
		case "file":
			if err := restoreCodeFile(ctx, c, root, e); err != nil {
				return fmt.Errorf("restore code snapshot file %q: %w", e.Path, err)
			}
		case "symlink":
			links = append(links, e)
		}
	}
	for _, e := range links {
		if err := root.Symlink(e.Target, e.Path); err != nil {
			return err
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		e := dirs[i]
		if err := root.Chmod(e.Path, fs.FileMode(e.Mode)); err != nil {
			return err
		}
	}
	return nil
}

func restoreCodeFile(ctx context.Context, c *syncclient.Client, root *os.Root, e spec.CodeWorkspaceEntry) (err error) {
	f, err := root.OpenFile(e.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	if err := download(ctx, c, "", e.SHA256, f); err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if info.Size() != e.Size {
		return errors.New("size mismatch")
	}
	return f.Chmod(fs.FileMode(e.Mode))
}
