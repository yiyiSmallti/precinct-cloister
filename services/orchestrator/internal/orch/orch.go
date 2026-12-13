// Package orch is the task lifecycle of SPEC 3.4: create and start a sandbox from a TaskSpec, turn its
// output into Events, pause it into a snapshot written back to sync, resume a snapshot in a new sandbox
// with the same session, stop it. Credentials reach the sandbox only as short-lived token files.
package orch

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/executor"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/gateway"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/tokens"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/workspace"
)

type Config struct {
	TaskDir     string   // per-run workspace and dsh home (persistent disk)
	SecretsRoot string   // per-run token files; must be on a tmpfs (e.g. /dev/shm/cloister)
	Args        []string // sandbox entry point (the runner that starts dsh)
	ProjectArgs []string // optional entry point for the project worker JSONL adapter
	UID, GID    uint32   // unprivileged user inside the sandbox
	Upstreams   gateway.Upstreams
	Timezone    string // sandbox TZ (defaults to Asia/Shanghai)
	StopGrace   time.Duration
	LeaseRenew  time.Duration
	Bundles     []spec.PackagePin // recorded in snapshot profile_lock
	CodeWrapper string            // executable shared by cloister-cli and git-remote-cloister
}

// Error carries an HTTP status and a contracts error code.
type Error struct {
	Status int
	Code   string
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

func bad(msg string, a ...any) error { return &Error{400, "invalid_request", fmt.Sprintf(msg, a...)} }

type Manager struct {
	cfg  Config
	st   *store.Store
	sync *syncclient.Client
	ex   executor.Executor
	iss  *tokens.Issuer
	// OnEvent, when set, receives every event after it is stored (bothost task-events Source, device stream).
	OnEvent func(e spec.Event, t *store.Task)

	mu    sync.Mutex
	runs  map[string]*run
	locks map[string]*sync.Mutex
}

type run struct {
	sessionAnswer string // guarded by the task lock, published only after successful writeback
	id            string
	h             executor.Handle
	gw            *gateway.Gateway
	dir           string // TaskDir/<run id>
	previewDir    string // writable host<->sandbox dir mounted at /run/cloister/preview
	secrets       string // SecretsRoot/<run id>
	cancel        context.CancelFunc
	stopping      bool
	wallTimer     *time.Timer
	inputMu       sync.Mutex
}

func New(cfg Config, st *store.Store, sc *syncclient.Client, ex executor.Executor, iss *tokens.Issuer) *Manager {
	if cfg.Timezone == "" {
		cfg.Timezone = "Asia/Shanghai"
	}
	if cfg.StopGrace == 0 {
		cfg.StopGrace = 10 * time.Second
	}
	if cfg.LeaseRenew == 0 {
		cfg.LeaseRenew = 5 * time.Minute
	}
	return &Manager{cfg: cfg, st: st, sync: sc, ex: ex, iss: iss, runs: map[string]*run{}, locks: map[string]*sync.Mutex{}}
}

func (m *Manager) lock(id string) func() {
	m.mu.Lock()
	l, ok := m.locks[id]
	if !ok {
		l = &sync.Mutex{}
		m.locks[id] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

func (m *Manager) getRun(id string) *run {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.runs[id]
}

func (m *Manager) setRun(id string, r *run) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r == nil {
		delete(m.runs, id)
	} else {
		m.runs[id] = r
	}
}

func newID(prefix string) string {
	b := make([]byte, 10)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

var scopeRE = regexp.MustCompile(`^[a-z][a-z0-9_.-]*(:[^\s]+)?$`)

func validate(sp *spec.TaskSpec) error {
	for name, v := range map[string]string{"task_id": sp.TaskID, "org_id": sp.OrgID, "org_user_id": sp.OrgUserID, "workspace_id": sp.WorkspaceID} {
		if !store.ValidID(v) {
			return bad("%s is not a valid id", name)
		}
	}
	switch {
	case sp.LeaseToken == "" && sp.Project == nil:
		return bad("lease_token is required: the task writes the workspace back with it")
	case sp.EnvPolicy != "strip_secrets":
		return bad("env_policy must be strip_secrets")
	case sp.Profile != "worker" && sp.Profile != "daily":
		return bad("profile must be worker or daily")
	case sp.Executor.Kind != "cloud":
		return bad("this orchestrator runs executor.kind cloud only")
	case sp.DshVersion == "" || sp.Tokens.GatewayKeyRef == "":
		return bad("dsh_version and tokens.gateway_key_ref are required")
	}
	if _, ok := executor.Tiers[sp.Executor.Tier]; !ok {
		return bad("executor.tier must be standard, large or daily")
	}
	if _, err := resources(sp); err != nil {
		return err
	}
	if sp.WorkspaceSource.Kind != "sync" || sp.WorkspaceSource.WorkspaceID != sp.WorkspaceID || sp.WorkspaceSource.Revision < 0 {
		return bad("workspace_source must be {kind: sync} for the task's own workspace (snapshots are resumed with resume)")
	}
	if sp.Project != nil {
		if err := validateProject(sp); err != nil {
			return err
		}
	}
	files := map[string]string{}
	for _, scope := range projectRepoScopes(sp.Project) {
		files[tokens.FileName(scope)] = scope
	}
	for _, bt := range sp.Tokens.BusinessTokens {
		scope, _, _ := strings.Cut(bt.Scope, ":")
		if scope == "repo.push" || scope == "repo.pr" {
			return bad("repo credentials are issued from the project code task binding")
		}
		if !scopeRE.MatchString(bt.Scope) || bt.TTLs < 1 || bt.TTLs > 3600 {
			return bad("business token %q: scope pattern and ttl_s 1..3600", bt.Scope)
		}
		// Scopes map to file names; two scopes sharing one file would overwrite each other's token.
		f := tokens.FileName(bt.Scope)
		if prev, ok := files[f]; ok {
			return bad("business tokens %q and %q would share the file %s", prev, bt.Scope, f)
		}
		files[f] = bt.Scope
	}
	return nil
}

// Launch creates the task and starts its first run (SPEC Create + Start).
func (m *Manager) Launch(ctx context.Context, sp spec.TaskSpec, returnTo *spec.Holder) (*store.Task, error) {
	if err := validate(&sp); err != nil {
		return nil, err
	}
	if returnTo != nil && (returnTo.Kind != "device" || !store.ValidID(returnTo.ID)) {
		return nil, bad("return_to must be a device holder")
	}
	if sp.Project != nil && returnTo != nil {
		return nil, bad("a project task does not transfer a device lease")
	}
	defer m.lock(sp.TaskID)()
	if _, err := m.st.GetTask(ctx, sp.TaskID); err == nil {
		return nil, &Error{409, "conflict", "task " + sp.TaskID + " exists"}
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	sess := sp.SessionID
	if sess == "" {
		sess = "s_" + sp.TaskID
	}
	t := &store.Task{TaskID: sp.TaskID, Spec: sp, ReturnTo: returnTo, State: "pending", SessionID: sess,
		BaseRev: sp.WorkspaceSource.Revision}
	// Write-back commits on top of the starting revision, so it must be the workspace head; otherwise the
	// task's work could never be saved. The lease goes straight back to the device.
	if sp.Project != nil {
		if err := m.loadProjectHead(ctx, t); err != nil {
			return nil, err
		}
	} else if head, err := m.sync.Latest(ctx, sp.OrgUserID, sp.WorkspaceID); err != nil {
		return nil, err
	} else if head != sp.WorkspaceSource.Revision {
		m.handBack(context.Background(), t)
		return nil, &Error{409, "revision_conflict", fmt.Sprintf("workspace is at revision %d, not %d; dispatch the current revision", head, sp.WorkspaceSource.Revision)}
	}
	if created, err := m.st.CreateTask(ctx, t); err != nil {
		return nil, err
	} else if !created {
		return nil, &Error{409, "conflict", "task or project assignment already exists"}
	}
	if err := m.start(ctx, t, nil); err != nil {
		t.State = "failed"
		_ = m.st.PutTask(context.Background(), t)
		// The device handed its lease over for this run; it gets it back when the run cannot start.
		m.handBack(context.Background(), t)
		m.emit(t, spec.Event{Type: "failed", Summary: "sandbox did not start", Error: &spec.EventError{Code: "start_failed", Message: err.Error()}})
		return nil, err
	}
	return t, nil
}

// start prepares a run (workspace, session, tokens, gateway) and starts the sandbox. Caller holds the task lock.
func (m *Manager) start(ctx context.Context, t *store.Task, snap *spec.Snapshot) (err error) {
	sp := &t.Spec
	res, err := resources(sp)
	if err != nil {
		return err
	}
	t.Run++
	r := &run{id: fmt.Sprintf("%s-r%d", t.TaskID, t.Run)}
	r.dir = filepath.Join(m.cfg.TaskDir, r.id)
	r.secrets = filepath.Join(m.cfg.SecretsRoot, r.id)
	ws, home, sock := filepath.Join(r.dir, "workspace"), filepath.Join(r.dir, "home"), filepath.Join(r.dir, "gw")
	var previousProjectTask *store.Task
	defer func() {
		if err != nil {
			// A sandbox that was created but not registered would otherwise keep running unreachable.
			if r.h != nil {
				if stopErr := r.h.Stop(context.Background(), 0); stopErr != nil {
					err = errors.Join(err, stopErr)
				}
			}
			m.teardown(r, true)
			if previousProjectTask != nil {
				if rollbackErr := m.st.PutTask(context.Background(), previousProjectTask); rollbackErr != nil {
					err = errors.Join(err, rollbackErr)
				}
			}
		}
	}()
	for _, d := range []string{home, sock, filepath.Join(home, ".cloister"), filepath.Join(home, "sessions")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(r.secrets, 0o750); err != nil {
		return err
	}
	user := sp.OrgUserID
	if sp.Project != nil {
		if err := m.materializeProject(ctx, t, snap, ws, home); err != nil {
			return err
		}
	} else if snap == nil {
		if _, err := workspace.Materialize(ctx, m.sync, user, sp.WorkspaceID, sp.WorkspaceSource.Revision, ws); err != nil {
			return fmt.Errorf("materialize workspace: %w", err)
		}
		t.BaseRev = sp.WorkspaceSource.Revision
	} else {
		if _, err := workspace.Materialize(ctx, m.sync, user, sp.WorkspaceID, snap.Revision, ws); err != nil {
			return fmt.Errorf("materialize snapshot: %w", err)
		}
		if err := workspace.RestoreSessions(ctx, m.sync, user, snap.SessionFiles, home); err != nil {
			return fmt.Errorf("restore sessions: %w", err)
		}
		t.BaseRev, t.SessionID = snap.Revision, snap.SessionID
	}
	taskInfo := map[string]any{
		"task_id": t.TaskID, "ticket_id": sp.TicketID, "session_id": t.SessionID, "prompt": sp.Prompt, "attachments": sp.Attachments,
		"profile": sp.Profile, "dsh_version": sp.DshVersion, "resumed": snap != nil, "data_class": sp.DataClass,
	}
	if sp.CloudEnvironment != nil {
		taskInfo["cloud_environment"] = sp.CloudEnvironment
	}
	if sp.Project != nil {
		taskInfo["project"], taskInfo["run"], taskInfo["base_revision"] = sp.Project, t.Run, t.BaseRev
	}
	taskFile, _ := json.MarshalIndent(taskInfo, "", "  ")
	if err := os.WriteFile(filepath.Join(home, ".cloister", "task.json"), taskFile, 0o644); err != nil {
		return err
	}
	// The sandbox user owns its workspace and home; token files stay root-owned, group-readable.
	if err := chownTree(r.dir, int(m.cfg.UID), int(m.cfg.GID)); err != nil {
		return err
	}
	if err := os.Chown(r.secrets, 0, int(m.cfg.GID)); err != nil {
		return err
	}
	rctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	if err := m.writeTokens(rctx, t, r); err != nil {
		return err
	}
	if sp.Project == nil {
		go m.renewLease(rctx, t.TaskID)
	}
	previewDir := filepath.Join(r.dir, "preview")
	if err := os.MkdirAll(previewDir, 0o755); err != nil {
		return err
	}
	if err := os.Chown(previewDir, int(m.cfg.UID), int(m.cfg.GID)); err != nil {
		return err
	}
	r.previewDir = previewDir
	channel := ""
	useOrg := sp.CloudEnvironment != nil && sp.CloudEnvironment.ModelSource != ""
	if useOrg {
		channel = sp.CloudEnvironment.DeviceChannel
	}
	if r.gw, err = gateway.StartSession(filepath.Join(sock, "api.sock"), t.TaskID, m.cfg.Upstreams, useOrg, channel); err != nil {
		return fmt.Errorf("gateway: %w", err)
	}
	env := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + executor.HomeMount, "LANG=C.UTF-8", "TZ=" + m.cfg.Timezone,
		"CLOISTER_TASK_ID=" + t.TaskID, "CLOISTER_SESSION_ID=" + t.SessionID,
		"CLOISTER_TASK_FILE=" + executor.HomeMount + "/.cloister/task.json",
		"CLOISTER_SECRETS_DIR=" + executor.SecretsMount, "CLOISTER_GATEWAY_SOCKET=" + executor.SocketMount + "/api.sock",
		"CLOISTER_PREVIEW_SOCKET=" + executor.PreviewMount + "/preview.sock",
		"DSH_PROFILE=" + sp.Profile, "DSH_VERSION=" + sp.DshVersion,
	}
	wrapper := ""
	args := m.cfg.Args
	if sp.Project != nil {
		if len(m.cfg.ProjectArgs) > 0 {
			args = m.cfg.ProjectArgs
		}
		env = append(env, "CLOISTER_PROJECT_ID="+sp.Project.ProjectID)
		if sp.Project.Kind == "code" {
			env = append(env, "CLOISTER_REPO="+sp.Project.Repo)
			if m.cfg.CodeWrapper != "" {
				// Containerd sees the shared task dir; the source packaged in the orchestrator image is private to it.
				source, err := os.ReadFile(m.cfg.CodeWrapper)
				if err != nil {
					return fmt.Errorf("read code wrapper: %w", err)
				}
				wrapper = filepath.Join(r.dir, "cloister-cli.mjs")
				if err := os.WriteFile(wrapper, source, 0o555); err != nil {
					return fmt.Errorf("stage code wrapper: %w", err)
				}
			}
		}
	}
	markRunning := func() error {
		t.State, t.SnapshotID, t.ProjectArchive = "running", "", nil
		return m.st.PutTask(ctx, t)
	}
	var beforeStart func() error
	if sp.Project != nil {
		beforeStart = func() error {
			var err error
			previousProjectTask, err = m.st.GetTask(ctx, t.TaskID)
			if err != nil {
				return err
			}
			return markRunning()
		}
	}
	r.h, err = m.ex.Run(ctx, executor.RunSpec{
		ID: r.id, Args: args, Env: env, WorkspaceDir: ws, HomeDir: home, SecretsDir: r.secrets, SocketDir: sock, PreviewDir: previewDir, CodeWrapper: wrapper,
		BeforeStart: beforeStart, Resources: res, UID: m.cfg.UID, GID: m.cfg.GID,
	})
	if err != nil {
		return err
	}
	if sp.Project == nil {
		if err := markRunning(); err != nil {
			return err
		}
	}
	m.setRun(t.TaskID, r)
	if snap == nil {
		label := sp.Executor.Tier
		if env := sp.CloudEnvironment; env != nil {
			label = fmt.Sprintf("%d 核 %d GiB · %s · %s", env.CPU, env.MemoryGiB, env.Runtime, env.Model)
			if env.Effort != "" {
				label += " · " + env.Effort
			}
		}
		m.emit(t, spec.Event{Type: "started", Summary: fmt.Sprintf("sandbox started on revision %d (%s)", t.BaseRev, label)})
	} else {
		m.emit(t, spec.Event{Type: "resumed", Summary: fmt.Sprintf("resumed from snapshot %s", snap.SnapshotID), SnapshotID: snap.SnapshotID})
	}
	if s := sp.Limits.WallClockS; s > 0 {
		r.wallTimer = time.AfterFunc(time.Duration(s)*time.Second, func() {
			m.endRun(t.TaskID, r, "failed", &spec.EventError{Code: "wall_clock", Message: fmt.Sprintf("ran longer than %d s", s)})
		})
	}
	go m.pump(t.TaskID, r)
	return nil
}

func chownTree(root string, uid, gid int) error {
	return filepath.Walk(root, func(p string, _ os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(p, uid, gid)
	})
}

// writeTokens issues the gateway token and each business token into the run's secrets directory and keeps
// rewriting them before they expire, until the run ends.
func (m *Manager) writeTokens(ctx context.Context, t *store.Task, r *run) error {
	sp := t.Spec
	ttl := tokens.MaxTTL
	if s := sp.Limits.WallClockS; s > 0 && time.Duration(s)*time.Second < ttl {
		ttl = time.Duration(s) * time.Second
	}
	items := []tokens.Item{{Scope: "gateway", File: "gateway.token", TTL: ttl}}
	for _, bt := range sp.Tokens.BusinessTokens {
		items = append(items, tokens.Item{Scope: bt.Scope, File: tokens.FileName(bt.Scope), TTL: time.Duration(bt.TTLs) * time.Second})
	}
	claims := tokens.Claims{Sub: sp.OrgUserID, OrgID: sp.OrgID, TaskID: t.TaskID}
	if p := sp.Project; p != nil {
		claims.ProjectID, claims.IssueID, claims.AssignmentID = p.ProjectID, p.IssueID, p.AssignmentID
		claims.Generation, claims.Run = p.Generation, t.Run
	}
	for _, scope := range projectRepoScopes(sp.Project) {
		items = append(items, tokens.Item{Scope: scope, File: tokens.FileName(scope), TTL: ttl})
	}
	return tokens.Keep(ctx, m.iss, r.secrets, int(m.cfg.GID), claims, items,
		func(f string, a ...any) { log.Printf("task %s: "+f, append([]any{t.TaskID}, a...)...) })
}

// renewLease keeps the task's workspace lease alive while it runs.
func (m *Manager) renewLease(ctx context.Context, taskID string) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(m.cfg.LeaseRenew):
			t, err := m.st.GetTask(ctx, taskID)
			if err != nil {
				continue
			}
			if _, err := m.sync.Renew(ctx, t.Spec.OrgUserID, "workspace:"+t.Spec.WorkspaceID, t.Spec.LeaseToken); err != nil {
				log.Printf("task %s: lease renew: %v", taskID, err)
			}
		}
	}
}

// pump turns the sandbox's stdout into Events: one JSON object per line with a type event.schema.json allows.
// Anything else is the process's own log output and is ignored.
func (m *Manager) pump(taskID string, r *run) {
	for line := range r.h.Lines() {
		var wire struct {
			spec.Event
			CaptureAck    bool   `json:"capture_ack"`
			SessionAnswer string `json:"session_answer"`
		}
		if json.Unmarshal([]byte(line), &wire) != nil || (!spec.EventTypes[wire.Type] && wire.Type != "report") {
			continue
		}
		if wire.Type == "progress" && wire.SessionAnswer != "" {
			m.saveAnswer(taskID, r, wire.SessionAnswer)
			continue
		}
		e := wire.Event
		switch e.Type {
		case "started", "paused", "resumed", "finished", "failed", "dropped":
			// Lifecycle events come from the orchestrator, not from inside the sandbox.
			continue
		}
		t, err := m.st.GetTask(context.Background(), taskID)
		if err != nil {
			continue
		}
		if e.Type == "report" {
			if t.Spec.Project == nil || t.State != "running" || m.getRun(taskID) != r || !validProjectReport(t.Spec.Project, e.Report) {
				continue
			}
			e.Summary, _ = e.Report["summary"].(string)
			if t.Spec.Project.Kind == "file" && e.Report["state"] == "ready" {
				if err := m.captureFileReady(taskID, r, e.Summary, e.Report, wire.CaptureAck); err != nil {
					log.Printf("task %s: capture file-ready report: %v", taskID, err)
					m.endRun(taskID, r, "failed", &spec.EventError{Code: "capture_failed", Message: "could not archive file-ready delivery"})
				}
				continue
			}
		} else {
			e.Report = nil
		}
		m.emitFromRun(taskID, r, spec.Event{Type: e.Type, Summary: e.Summary, DshEventRef: e.DshEventRef, Approval: e.Approval, Question: e.Question, Tool: e.Tool, Error: e.Error, Report: e.Report})
	}
	<-r.h.Exited()
	if code := r.h.ExitCode(); code == 0 {
		m.endRun(taskID, r, "finished", nil)
	} else {
		m.endRun(taskID, r, "failed", &spec.EventError{Code: "exit", Message: fmt.Sprintf("sandbox exited with status %d", code)})
	}
}

// Never let a late response cross a pause, cancel or resume boundary.
func (m *Manager) saveAnswer(taskID string, r *run, answer string) {
	defer m.lock(taskID)()
	if m.getRun(taskID) != r || r.stopping || len(answer) > 48*1024 {
		return
	}
	r.sessionAnswer = strings.TrimSpace(answer)
}

// emitFromRun stores an event the sandbox of run r wrote, only while r is still the task's running run. Pause, Cancel
// and the end of a run mark the run stopping under the task lock before its sandbox is stopped and its end event is
// written, so what the sandbox wrote but pump had not read by then (stdout is buffered) is dropped: nothing of a run
// follows its paused / dropped / finished / failed event, or lands after the next run's started / resumed.
func (m *Manager) emitFromRun(taskID string, r *run, e spec.Event) {
	defer m.lock(taskID)()
	if m.getRun(taskID) != r || r.stopping {
		return
	}
	t, err := m.st.GetTask(context.Background(), taskID)
	if err != nil || t.State != "running" {
		return
	}
	m.emit(t, e)
}

func (m *Manager) emit(t *store.Task, e spec.Event) {
	identifyEvent(t, &e)
	if err := m.st.AppendEvent(context.Background(), &e); err != nil {
		log.Printf("task %s: store event: %v", t.TaskID, err)
		return
	}
	m.eventSaved(t, e)
}

func identifyEvent(t *store.Task, e *spec.Event) {
	e.TaskID, e.TicketID, e.TS = t.TaskID, t.Spec.TicketID, spec.Now()
	if t.Spec.Project != nil {
		e.Run = t.Run
	}
	if e.Summary == "" {
		e.Summary = e.Type
	}
}

func (m *Manager) eventSaved(t *store.Task, e spec.Event) {
	t.LastSeq = e.Seq
	if m.OnEvent != nil {
		m.OnEvent(e, t)
	}
}

// endRun finishes a run that ended on its own (exit or wall clock): write back, then finished/failed.
func (m *Manager) endRun(taskID string, r *run, state string, why *spec.EventError) {
	defer m.lock(taskID)()
	if m.getRun(taskID) != r || r.stopping {
		return // paused or cancelled meanwhile; that path finishes the run
	}
	r.stopping = true
	t, err := m.st.GetTask(context.Background(), taskID)
	if err != nil {
		return
	}
	if err := r.h.Stop(context.Background(), m.cfg.StopGrace); err != nil {
		log.Printf("task %s: stop sandbox: %v", taskID, err)
		r.stopping = false
		return
	}
	if _, err := m.finish(context.Background(), t, r, state, why); err != nil {
		log.Printf("task %s: %v", taskID, err)
	}
}

// finish writes the run's workspace and session back to sync as a snapshot, hands the lease back,
// tears the run down and records the end state. The sandbox must already be stopped.
func (m *Manager) finish(ctx context.Context, t *store.Task, r *run, state string, why *spec.EventError) (*spec.Snapshot, error) {
	sp := t.Spec
	user := sp.OrgUserID
	ws, home := filepath.Join(r.dir, "workspace"), filepath.Join(r.dir, "home")
	snap, err := func() (*spec.Snapshot, error) {
		if sp.Project != nil {
			return m.archiveProject(ctx, t, ws, home, state)
		}
		rev, err := workspace.Commit(ctx, m.sync, user, sp.WorkspaceID, sp.LeaseToken, t.BaseRev, ws)
		if err != nil {
			return nil, fmt.Errorf("write back workspace: %w", err)
		}
		files, err := workspace.SaveSessions(ctx, m.sync, user, sp.WorkspaceID, sp.LeaseToken, home)
		if err != nil {
			return nil, fmt.Errorf("write back session: %w", err)
		}
		sn := &spec.Snapshot{
			SnapshotID: newID("snap"), TaskID: t.TaskID, WorkspaceID: sp.WorkspaceID, Revision: rev.Revision, SessionID: t.SessionID,
			CreatedAt: spec.Now(), SessionFiles: files,
			ProfileLock: spec.ProfileLock{Profile: sp.Profile, DshVersion: sp.DshVersion, Bundles: m.cfg.Bundles},
			Metadata:    spec.SnapMeta{LastEventSeq: t.LastSeq},
		}
		if sn.ProfileLock.Bundles == nil {
			sn.ProfileLock.Bundles = []spec.PackagePin{}
		}
		return sn, m.st.PutSnapshot(ctx, sn, user)
	}()
	if err != nil {
		// Keep the run directory: the work is still on disk and can be recovered by hand.
		m.teardown(r, false)
		m.setRun(t.TaskID, nil)
		t.State = "failed"
		_ = m.st.PutTask(ctx, t)
		m.emit(t, spec.Event{Type: "failed", Summary: "could not write the workspace back", Error: &spec.EventError{Code: "writeback", Message: err.Error()}})
		return nil, err
	}
	m.handBack(ctx, t)
	t.State, t.SnapshotID = state, snap.SnapshotID
	t.ProjectArchive = snap.ProjectArchive
	err = m.st.PutTask(ctx, t)
	m.teardown(r, err == nil)
	m.setRun(t.TaskID, nil)
	if err != nil {
		return nil, err
	}
	switch state {
	case "paused":
		m.emit(t, spec.Event{Type: "paused", Summary: fmt.Sprintf("paused; workspace revision %d and session saved", snap.Revision), SnapshotID: snap.SnapshotID})
	case "finished":
		summary := fmt.Sprintf("finished; workspace revision %d", snap.Revision)
		if sp.Project == nil && r.sessionAnswer != "" {
			summary = r.sessionAnswer
		}
		m.emit(t, spec.Event{Type: "finished", Summary: summary, SnapshotID: snap.SnapshotID})
	default:
		m.emit(t, spec.Event{Type: "failed", Summary: why.Message, SnapshotID: snap.SnapshotID, Error: why})
	}
	return snap, nil
}

// handBack transfers the workspace lease to the dispatching device (if any).
func (m *Manager) handBack(ctx context.Context, t *store.Task) {
	if t.ReturnTo == nil {
		return
	}
	if _, err := m.sync.Transfer(ctx, t.Spec.OrgUserID, "workspace:"+t.Spec.WorkspaceID, t.Spec.LeaseToken, map[string]string{"kind": t.ReturnTo.Kind, "id": t.ReturnTo.ID}); err != nil {
		log.Printf("task %s: hand lease back to %s: %v", t.TaskID, t.ReturnTo.ID, err)
	}
}

func (m *Manager) teardown(r *run, removeDir bool) {
	if r.wallTimer != nil {
		r.wallTimer.Stop()
	}
	if r.cancel != nil {
		r.cancel()
	}
	if r.gw != nil {
		_ = r.gw.Close()
	}
	// Tokens go first and always; they must not outlive the run.
	_ = os.RemoveAll(r.secrets)
	if removeDir {
		_ = os.RemoveAll(r.dir)
	}
}

func (m *Manager) runningRun(t *store.Task) (*run, error) {
	r := m.getRun(t.TaskID)
	if r == nil || t.State != "running" || r.stopping {
		return nil, &Error{409, "invalid_state", fmt.Sprintf("task %s is %s", t.TaskID, t.State)}
	}
	return r, nil
}

// Pause stops the sandbox and writes a snapshot (SPEC Pause → snapshot_id); the lease goes back to the device.
//
// expectedRun, when not 0, fences the pause to that run of the task: a caller that decided on what an earlier run
// did (the watchdog) must not stop the run that followed a resume.
func (m *Manager) Pause(ctx context.Context, taskID string, expectedRun int) (*spec.Snapshot, error) {
	defer m.lock(taskID)()
	t, err := m.task(ctx, taskID)
	if err != nil {
		return nil, err
	}
	if expectedRun != 0 && t.Run != expectedRun {
		return nil, &Error{409, "run_changed", fmt.Sprintf("task %s is in run %d, not %d", t.TaskID, t.Run, expectedRun)}
	}
	r, err := m.runningRun(t)
	if err != nil {
		return nil, err
	}
	r.stopping = true
	// Stopping must not depend on the caller's request staying open.
	if err := r.h.Stop(context.Background(), m.cfg.StopGrace); err != nil {
		r.stopping = false
		return nil, err
	}
	return m.finish(context.Background(), t, r, "paused", nil)
}

// Resume starts a new sandbox from a snapshot with the same session (SPEC Resume(snapshot_id)).
// The device hands the workspace lease to the task again and passes the new token.
// tier, when set, changes the resource tier for this and later runs (e.g. standard → large).
func (m *Manager) Resume(ctx context.Context, taskID, snapshotID, leaseToken, tier string) (*store.Task, error) {
	defer m.lock(taskID)()
	t, err := m.task(ctx, taskID)
	if err != nil {
		return nil, err
	}
	if t.State != "paused" && t.State != "failed" && t.State != "finished" {
		return nil, &Error{409, "invalid_state", fmt.Sprintf("task %s is %s", taskID, t.State)}
	}
	if t.Spec.Project != nil {
		return nil, &Error{409, "invalid_state", "use the project rebase endpoint with the exact run and assignment"}
	}
	if snapshotID == "" {
		snapshotID = t.SnapshotID
	}
	if leaseToken == "" {
		return nil, bad("lease_token is required: hand the workspace lease to the task first")
	}
	snap, _, err := m.st.GetSnapshot(ctx, snapshotID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && snap.TaskID != taskID) {
		return nil, &Error{404, "not_found", "snapshot not found for this task"}
	} else if err != nil {
		return nil, err
	}
	if tier != "" {
		if _, ok := executor.Tiers[tier]; !ok || tier == "daily" {
			return nil, bad("tier must be standard or large")
		}
		t.Spec.Executor.Tier = tier
	}
	t.Spec.LeaseToken = leaseToken
	// The device handed the lease to the task for this resume; any failure from here gives it back.
	fail := func(err error) (*store.Task, error) {
		m.handBack(context.Background(), t)
		return nil, err
	}
	// Write-back commits on top of the snapshot's revision, so the workspace must not have moved on.
	if head, err := m.sync.Latest(ctx, t.Spec.OrgUserID, t.Spec.WorkspaceID); err != nil {
		return fail(err)
	} else if head != snap.Revision {
		return fail(&Error{409, "revision_conflict", fmt.Sprintf("workspace is at revision %d, snapshot %s is revision %d; launch a new task from the current revision", head, snap.SnapshotID, snap.Revision)})
	}
	if err := m.start(ctx, t, snap); err != nil {
		return fail(err)
	}
	return t, nil
}

// Cancel stops the sandbox without writing back; the lease goes back to the device.
func (m *Manager) Cancel(ctx context.Context, taskID string) (*store.Task, error) {
	defer m.lock(taskID)()
	t, err := m.task(ctx, taskID)
	if err != nil {
		return nil, err
	}
	if r := m.getRun(taskID); r != nil && !r.stopping {
		r.stopping = true
		if err := r.h.Stop(context.Background(), m.cfg.StopGrace); err != nil {
			r.stopping = false
			return nil, err
		}
		m.teardown(r, true)
		m.setRun(taskID, nil)
		m.handBack(ctx, t)
	} else if t.State != "paused" {
		return nil, &Error{409, "invalid_state", fmt.Sprintf("task %s is %s", taskID, t.State)}
	}
	t.State = "cancelled"
	if err := m.st.PutTask(ctx, t); err != nil {
		return nil, err
	}
	m.emit(t, spec.Event{Type: "dropped", Summary: "cancelled"})
	return t, nil
}

// Send writes one JSON line to the sandbox's stdin (approvals and answers for the runner).
func (m *Manager) Send(ctx context.Context, taskID string, msg json.RawMessage) error {
	unlock := m.lock(taskID)
	t, err := m.task(ctx, taskID)
	if err != nil {
		unlock()
		return err
	}
	r, err := m.runningRun(t)
	unlock()
	if err != nil {
		return err
	}
	if t.Spec.Project != nil {
		return m.sendProjectInput(ctx, t.TaskID, r, msg)
	}
	return r.h.Send([]byte(strings.ReplaceAll(string(msg), "\n", " ")))
}

func (m *Manager) task(ctx context.Context, id string) (*store.Task, error) {
	t, err := m.st.GetTask(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return nil, &Error{404, "not_found", "task not found"}
	}
	return t, err
}

func (m *Manager) Task(ctx context.Context, id string) (*store.Task, error) { return m.task(ctx, id) }

// RegisterPreviewSocketForTest binds a host preview directory to a synthetic running task for tests.
func (m *Manager) RegisterPreviewSocketForTest(id, previewDir string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runs[id] = &run{id: id, previewDir: previewDir}
}

// PreviewSocket returns the host path to a running task's preview Unix socket.
// Returns 404 when the task is not running and 503 when the sandbox has not opened preview.sock.
func (m *Manager) PreviewSocket(id string) (string, error) {
	m.mu.Lock()
	r := m.runs[id]
	var previewDir string
	if r != nil && !r.stopping {
		previewDir = r.previewDir
	}
	m.mu.Unlock()
	if previewDir == "" {
		return "", &Error{Status: 404, Code: "not_running", Msg: "task is not running"}
	}
	sockPath := filepath.Join(previewDir, "preview.sock")
	info, err := os.Stat(sockPath)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		return "", &Error{Status: 503, Code: "preview_unavailable", Msg: "session preview socket is not listening"}
	}
	return sockPath, nil
}

// Recover cleans up after a previous process: sandboxes are removed and their tasks marked failed.
func (m *Manager) Recover(ctx context.Context) error {
	if err := m.ex.Cleanup(ctx); err != nil {
		return err
	}
	ids, err := m.st.FailRunning(ctx)
	for _, id := range ids {
		if t, err := m.st.GetTask(ctx, id); err == nil {
			m.emit(t, spec.Event{Type: "failed", Summary: "orchestrator restarted while the task ran", Error: &spec.EventError{Code: "orchestrator_restart", Message: "the sandbox was lost; resume from the last snapshot"}})
		}
	}
	_ = os.RemoveAll(m.cfg.SecretsRoot)
	return err
}
