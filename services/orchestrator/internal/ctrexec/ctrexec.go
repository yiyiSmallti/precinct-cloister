// Package ctrexec runs sandboxes as containerd containers (SPEC 3.4): one container per run, read-only root
// filesystem, its own network namespace with only loopback (the gateway socket is the way out), cgroup
// limits per tier, no new privileges, an unprivileged user, and only the mounts the RunSpec names.
package ctrexec

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"sync"
	"syscall"
	"time"

	containerd "github.com/containerd/containerd/v2/client"
	"github.com/containerd/containerd/v2/core/containers"
	"github.com/containerd/containerd/v2/pkg/cio"
	"github.com/containerd/containerd/v2/pkg/namespaces"
	"github.com/containerd/containerd/v2/pkg/oci"
	specs "github.com/opencontainers/runtime-spec/specs-go"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
)

const label = "precinct.cloister/sandbox"

// logWriter forwards the sandbox's stderr to the orchestrator log, line by line, capped per line.
type logWriter struct {
	prefix string
	mu     sync.Mutex
	buf    []byte
}

func (w *logWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			if len(w.buf) > 8<<10 {
				log.Printf("%s%s", w.prefix, w.buf[:8<<10])
				w.buf = w.buf[:0]
			}
			return len(p), nil
		}
		line := w.buf[:i]
		if len(line) > 8<<10 {
			line = line[:8<<10]
		}
		log.Printf("%s%s", w.prefix, line)
		w.buf = w.buf[i+1:]
	}
}

type Executor struct {
	client    *containerd.Client
	namespace string
	// Rootfs is the sandbox root filesystem directory (Node + dsh + bundle + runner).
	Rootfs string
}

func New(address, namespace, rootfs string) (*Executor, error) {
	c, err := containerd.New(address)
	if err != nil {
		return nil, fmt.Errorf("containerd %s: %w", address, err)
	}
	return &Executor{client: c, namespace: namespace, Rootfs: rootfs}, nil
}

func (e *Executor) ctx(ctx context.Context) context.Context {
	return namespaces.WithNamespace(ctx, e.namespace)
}

func bind(src, dst string, ro bool) specs.Mount {
	opts := []string{"rbind", "nosuid", "nodev"}
	if ro {
		opts = append(opts, "ro")
	} else {
		opts = append(opts, "rw")
	}
	return specs.Mount{Destination: dst, Type: "bind", Source: src, Options: opts}
}

func (e *Executor) Run(ctx context.Context, s executor.RunSpec) (executor.Handle, error) {
	ctx = e.ctx(ctx)
	mounts := []specs.Mount{
		bind(s.WorkspaceDir, executor.WorkspaceMount, false),
		bind(s.HomeDir, executor.HomeMount, false),
		bind(s.SecretsDir, executor.SecretsMount, true),
		bind(s.SocketDir, executor.SocketMount, true),
		{Destination: "/tmp", Type: "tmpfs", Source: "tmpfs", Options: []string{"nosuid", "nodev", "mode=1777", "size=268435456"}},
	}
	if s.PreviewDir != "" {
		mounts = append(mounts, bind(s.PreviewDir, executor.PreviewMount, false))
	}
	if s.CodeWrapper != "" {
		for _, dst := range []string{"/usr/local/bin/cloister-cli", "/usr/local/bin/git-remote-cloister"} {
			mounts = append(mounts, specs.Mount{Destination: dst, Type: "bind", Source: s.CodeWrapper, Options: []string{"bind", "ro", "nosuid", "nodev"}})
		}
	}
	r := s.Resources
	opts := []oci.SpecOpts{
		oci.WithRootFSPath(e.Rootfs),
		oci.WithRootFSReadonly(),
		oci.WithProcessArgs(s.Args...),
		// Replaces the default environment entirely: what the RunSpec lists is all the sandbox gets.
		func(_ context.Context, _ oci.Client, _ *containers.Container, sp *oci.Spec) error {
			sp.Process.Env = s.Env
			return nil
		},
		oci.WithProcessCwd(executor.WorkspaceMount),
		oci.WithHostname("sandbox"),
		oci.WithUIDGID(s.UID, s.GID),
		oci.WithNoNewPrivileges,
		oci.WithMounts(mounts),
		oci.WithMemoryLimit(uint64(r.MemoryBytes)),
		oci.WithCPUShares(r.CPUShares),
		oci.WithPidsLimit(r.Pids),
	}
	if r.CPU > 0 {
		opts = append(opts, oci.WithCPUCFS(int64(r.CPU)*100000, 100000))
	}
	c, err := e.client.NewContainer(ctx, s.ID, containerd.WithNewSpec(opts...), containerd.WithContainerLabels(map[string]string{label: "1"}))
	if err != nil {
		return nil, fmt.Errorf("create container: %w", err)
	}
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	task, err := c.NewTask(ctx, cio.NewCreator(cio.WithStreams(stdinR, stdoutW, &logWriter{prefix: "sandbox " + s.ID + ": "})))
	if err != nil {
		_ = c.Delete(ctx)
		return nil, fmt.Errorf("create task: %w", err)
	}
	// Wait must outlive the caller's context (often an HTTP request): a cancelled Wait reports exit 255.
	exitCh, err := task.Wait(e.ctx(context.Background()))
	if err != nil {
		_, _ = task.Delete(ctx, containerd.WithProcessKill)
		_ = c.Delete(ctx)
		return nil, err
	}
	h := &handle{id: s.ID, c: c, task: task, stdin: stdinW, stdout: stdoutW, lines: make(chan string, 256), exited: make(chan struct{}), ns: e}
	go h.read(stdoutR)
	go func() {
		st := <-exitCh
		code, _, werr := st.Result()
		h.code = int(code)
		if werr != nil {
			log.Printf("sandbox %s: wait: %v", s.ID, werr)
		}
		close(h.exited)
		// The process can exit immediately after a report. Let the shim copy its final stdout first.
		task.IO().Wait()
		stdoutW.Close()
	}()
	if s.BeforeStart != nil {
		if err := s.BeforeStart(); err != nil {
			_ = h.Stop(context.Background(), 0)
			return nil, err
		}
	}
	if err := task.Start(ctx); err != nil {
		_ = h.Stop(context.Background(), 0)
		return nil, fmt.Errorf("start task: %w", err)
	}
	return h, nil
}

// Cleanup kills and removes every sandbox container in the namespace (left over from a crash).
func (e *Executor) Cleanup(ctx context.Context) error {
	ctx = e.ctx(ctx)
	cs, err := e.client.Containers(ctx, fmt.Sprintf("labels.%q==1", label))
	if err != nil {
		return err
	}
	for _, c := range cs {
		if t, err := c.Task(ctx, nil); err == nil {
			_, _ = t.Delete(ctx, containerd.WithProcessKill)
		}
		_ = c.Delete(ctx)
	}
	return nil
}

type handle struct {
	id     string
	c      containerd.Container
	task   containerd.Task
	stdin  *io.PipeWriter
	stdout *io.PipeWriter
	lines  chan string
	exited chan struct{}
	code   int
	ns     *Executor
	mu     sync.Mutex
	done   bool
}

func (h *handle) read(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		h.lines <- sc.Text()
	}
	io.Copy(io.Discard, r)
	close(h.lines)
}

func (h *handle) ID() string                       { return h.id }
func (h *handle) Lines() <-chan string             { return h.lines }
func (h *handle) Exited() <-chan struct{}          { return h.exited }
func (h *handle) ExitCode() int                    { return h.code }
func (h *handle) Freeze(ctx context.Context) error { return h.task.Pause(h.ns.ctx(ctx)) }
func (h *handle) Thaw(ctx context.Context) error   { return h.task.Resume(h.ns.ctx(ctx)) }
func (h *handle) Send(line []byte) error {
	_, err := h.stdin.Write(append(append([]byte{}, line...), '\n'))
	return err
}

func (h *handle) Stop(ctx context.Context, grace time.Duration) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.done {
		return nil
	}
	ctx = h.ns.ctx(ctx)
	select {
	case <-h.exited:
	default:
		_ = h.task.Kill(ctx, syscall.SIGTERM)
		select {
		case <-h.exited:
		case <-time.After(grace):
			_ = h.task.Kill(ctx, syscall.SIGKILL, containerd.WithKillAll)
			select {
			case <-h.exited:
			case <-time.After(10 * time.Second):
				return errors.New("sandbox did not exit after SIGKILL")
			}
		}
	}
	h.stdin.Close()
	h.stdout.Close()
	if _, err := h.task.Delete(ctx); err != nil && !errors.Is(err, context.Canceled) {
		_, _ = h.task.Delete(ctx, containerd.WithProcessKill)
	}
	h.done = true
	return h.c.Delete(ctx)
}
