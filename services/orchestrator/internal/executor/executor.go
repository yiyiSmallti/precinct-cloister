// Package executor is the boundary between the orchestrator and whatever runs a sandbox.
// The orchestrator (internal/orch) implements the task lifecycle of SPEC 3.4 — Create/Start, Pause →
// snapshot, Resume(snapshot), Stop, Events — on top of this smaller interface: run one sandbox process,
// read its stdout lines, write to its stdin, stop it. internal/ctrexec runs it in a containerd container.
package executor

import (
	"context"
	"time"
)

// Tier resource limits (SPEC 3.4 resource tiers, via cgroups).
type Resources struct {
	CPU         int
	MemoryBytes int64
	CPUShares   uint64
	Pids        int64
}

var Tiers = map[string]Resources{
	"daily":    {MemoryBytes: 512 << 20, CPUShares: 256, Pids: 256},
	"standard": {CPU: 1, MemoryBytes: 2 << 30, CPUShares: 1024, Pids: 1024},
	"large":    {CPU: 4, MemoryBytes: 8 << 30, CPUShares: 4096, Pids: 4096},
}

// RunSpec describes one sandbox run.
type RunSpec struct {
	ID          string       // unique per run (a resumed task gets a new run id)
	Args        []string     // process inside the sandbox
	Env         []string     // the complete environment (already filtered: no credentials)
	BeforeStart func() error // publishes project task identity before the process can use its credentials
	// Host directories mounted into the sandbox.
	WorkspaceDir string // → /workspace (rw, cwd)
	HomeDir      string // → /home/dsh (rw, dsh home)
	SecretsDir   string // → /run/cloister/secrets (ro, on a tmpfs)
	SocketDir    string // → /run/cloister/gw (ro, holds the gateway socket)
	PreviewDir   string // → /run/cloister/preview (rw, optional inbound preview socket)
	CodeWrapper  string // optional executable mounted read-only as cloister-cli and git-remote-cloister
	Resources    Resources
	UID, GID     uint32
}

// Handle is a running sandbox.
type Handle interface {
	ID() string
	// Lines delivers stdout line by line; it is closed when the process's stdout closes.
	Lines() <-chan string
	// Send writes one line to the process's stdin.
	Send(line []byte) error
	// Exited is closed when the process has exited; ExitCode is valid afterwards.
	Exited() <-chan struct{}
	ExitCode() int
	// Freeze and Thaw bracket a consistent on-disk checkpoint of a live worker.
	Freeze(ctx context.Context) error
	Thaw(ctx context.Context) error
	// Stop asks the process to end (SIGTERM), kills it after grace, and removes the sandbox.
	Stop(ctx context.Context, grace time.Duration) error
}

type Executor interface {
	Run(ctx context.Context, s RunSpec) (Handle, error)
	// Cleanup removes sandboxes left over from a previous orchestrator process.
	Cleanup(ctx context.Context) error
}

// Mount points inside the sandbox.
const (
	WorkspaceMount = "/workspace"
	HomeMount      = "/home/dsh"
	SecretsMount   = "/run/cloister/secrets"
	SocketMount    = "/run/cloister/gw"
	PreviewMount   = "/run/cloister/preview"
)
