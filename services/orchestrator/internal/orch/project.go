package orch

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/syncclient"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/workspace"
)

var repoSegment = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$`)

func validateProject(sp *spec.TaskSpec) error {
	p := sp.Project
	if !repoSegment.MatchString(p.ProjectID) || p.ProjectID != sp.WorkspaceID || !store.ValidID(p.IssueID) ||
		!store.ValidID(p.AssignmentID) || !store.ValidID(sp.TicketID) || p.Generation < 1 || p.Generation > 2147483647 {
		return bad("project requires matching project/workspace ids, issue, ticket, assignment and generation")
	}
	if sp.Profile != "worker" || sp.Executor.Tier == "daily" || sp.LeaseToken != "" || strings.HasPrefix(sp.OrgUserID, "project:") {
		return bad("project tasks require an assigned cloud worker without a device lease")
	}
	if sp.SessionID != "" && !store.ValidID(sp.SessionID) {
		return bad("project session_id must be a valid id")
	}
	switch p.Kind {
	case "code":
		owner, name, _ := strings.Cut(p.Repo, "/")
		if !repoSegment.MatchString(owner) || !repoSegment.MatchString(name) {
			return bad("code tasks require one bound owner/repo")
		}
	case "file", "answer":
		if p.Repo != "" {
			return bad("only a code task can bind a repository")
		}
	default:
		return bad("project.kind must be file, code or answer")
	}
	switch sp.DataClass {
	case "public", "internal", "confidential":
		return nil
	default:
		return bad("invalid project task data_class")
	}
}

func validProjectReport(p *spec.ProjectTask, report map[string]any) bool {
	state, _ := report["state"].(string)
	if _, ok := report["summary"].(string); !ok {
		return false
	}
	deliverable, hasDeliverable := report["deliverable"]
	switch state {
	case "ready":
		d, ok := deliverable.(map[string]any)
		return ok && d["kind"] == p.Kind && (p.Kind != "code" || d["repo"] == p.Repo)
	case "progress", "waiting", "blocked", "failed", "dropped":
		return !hasDeliverable
	default:
		return false
	}
}

func (m *Manager) sendProjectInput(ctx context.Context, taskID string, r *run, msg json.RawMessage) error {
	var body struct {
		Type string `json:"type"`
		ID   string `json:"input_id"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(msg, &body); err != nil || body.Type != "message" || !store.ValidID(body.ID) || body.Text == "" {
		return bad("project input requires {type: message, input_id, text}")
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(body.Text)))
	r.inputMu.Lock()
	defer r.inputMu.Unlock()
	var previous string
	err := m.st.DB.QueryRow(ctx, "SELECT digest FROM project_task_inputs WHERE task_id=$1 AND input_id=$2", taskID, body.ID).Scan(&previous)
	if err == nil {
		if previous != digest {
			return &Error{409, "conflict", "input_id already belongs to another message"}
		}
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	wire, err := json.Marshal(body)
	if err != nil {
		return err
	}
	if err := r.h.Send(wire); err != nil {
		return err
	}
	recordCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = m.st.DB.Exec(recordCtx, "INSERT INTO project_task_inputs(task_id,input_id,digest) VALUES ($1,$2,$3)", taskID, body.ID, digest)
	return err
}

func projectUser(t *store.Task) string {
	return "project:" + t.Spec.Project.ProjectID
}

func (m *Manager) codeSnapshotBlobs(t *store.Task) *syncclient.Client {
	p := t.Spec.Project
	binding := strings.Join([]string{t.Spec.OrgID, t.Spec.OrgUserID, p.ProjectID, p.IssueID,
		p.AssignmentID, strconv.Itoa(p.Generation), p.Repo, t.TaskID}, "\x00")
	return m.sync.CodeSnapshotBlobs(fmt.Sprintf("%x", sha256.Sum256([]byte(binding))))
}

func projectRepoScopes(p *spec.ProjectTask) []string {
	if p == nil || p.Kind != "code" {
		return nil
	}
	ref := p.ProjectID + "/" + p.Repo
	return []string{"repo.push:" + ref, "repo.pr:" + ref}
}

// loadProjectHead uses the project's registered workspace and never a member-device workspace.
func (m *Manager) loadProjectHead(ctx context.Context, t *store.Task) error {
	head, class, err := m.sync.ProjectHead(ctx, t.Spec.Project.ProjectID)
	if err != nil {
		return projectSyncError(err)
	}
	if class == "confidential" || (class == "internal" && t.Spec.DataClass == "public") {
		t.Spec.DataClass = class
	}
	t.BaseRev, t.Spec.WorkspaceSource.Revision = head, head
	return nil
}

func projectSyncError(err error) error {
	var upstream *syncclient.APIError
	if errors.As(err, &upstream) && upstream.Status >= 400 && upstream.Status < 500 {
		return &Error{upstream.Status, upstream.Code, upstream.Message}
	}
	return err
}

func (m *Manager) materializeProject(ctx context.Context, t *store.Task, snap *spec.Snapshot, ws, home string) error {
	user := projectUser(t)
	if snap != nil && t.Spec.Project.Kind == "code" {
		// start has advanced the run in memory. Only the snapshot of the preceding run can be restored.
		entries, err := m.st.CodeSnapshot(ctx, t, snap.SnapshotID, t.Run-1)
		if errors.Is(err, store.ErrNotFound) {
			return &Error{409, "code_workspace_unavailable", "this code snapshot has no private worktree for the current assignment and run"}
		}
		if err != nil {
			return fmt.Errorf("read private code snapshot: %w", err)
		}
		if err := workspace.RestoreCode(ctx, m.codeSnapshotBlobs(t), ws, entries); err != nil {
			return fmt.Errorf("restore private code snapshot: %w", err)
		}
		t.BaseRev, t.Spec.WorkspaceSource.Revision = snap.Revision, snap.Revision
	} else if snap != nil && snap.ProjectArchive != nil && snap.Revision == t.BaseRev {
		entries, err := m.sync.ProjectManifest(ctx, snap.ProjectArchive)
		if err != nil {
			return fmt.Errorf("read project snapshot: %w", err)
		}
		if err := workspace.MaterializeEntries(ctx, m.sync, user, entries, ws); err != nil {
			return fmt.Errorf("materialize project snapshot: %w", err)
		}
	} else if _, err := workspace.Materialize(ctx, m.sync, user, t.Spec.WorkspaceID, t.BaseRev, ws); err != nil {
		return fmt.Errorf("materialize project: %w", err)
	}
	if snap != nil {
		if err := workspace.RestoreSessions(ctx, m.sync, t.Spec.OrgUserID, snap.SessionFiles, home); err != nil {
			return fmt.Errorf("restore project worker session: %w", err)
		}
		t.SessionID = snap.SessionID
	}
	return nil
}

func proposalIdentity(t *store.Task, round int) *spec.ProjectProposal {
	p := t.Spec.Project
	return &spec.ProjectProposal{
		ProjectID: p.ProjectID, WorkspaceID: t.Spec.WorkspaceID, IssueID: p.IssueID, AssignmentID: p.AssignmentID,
		TaskID: t.TaskID, TicketID: t.Spec.TicketID, Generation: p.Generation, OrgUserID: t.Spec.OrgUserID,
		Run: t.Run, Round: round, Parent: t.BaseRev,
	}
}

func (m *Manager) archiveProject(ctx context.Context, t *store.Task, ws, home, state string) (*spec.Snapshot, error) {
	files, err := workspace.SaveSessions(ctx, m.sync, t.Spec.OrgUserID, "", "", home)
	if err != nil {
		return nil, fmt.Errorf("archive project worker session: %w", err)
	}
	var archive *spec.ProjectProposal
	if t.Spec.Project.Kind == "file" && (state == "finished" || state == "paused") {
		entries, err := workspace.Archive(ctx, m.sync, projectUser(t), ws)
		if err != nil {
			return nil, fmt.Errorf("archive project workspace: %w", err)
		}
		archive, err = m.sync.Propose(ctx, proposalIdentity(t, 0), entries)
		if err != nil {
			var upstream *syncclient.APIError
			if !errors.As(err, &upstream) || upstream.Code != "project_closed" {
				return nil, fmt.Errorf("register the worker's project archive: %w", err)
			}
			archive = nil
		}
	}
	sn := &spec.Snapshot{
		SnapshotID: newID("snap"), TaskID: t.TaskID, WorkspaceID: t.Spec.WorkspaceID, Revision: t.BaseRev,
		SessionID: t.SessionID, CreatedAt: spec.Now(), SessionFiles: files, ProjectArchive: archive,
		ProfileLock: spec.ProfileLock{Profile: t.Spec.Profile, DshVersion: t.Spec.DshVersion, Bundles: m.cfg.Bundles},
		Metadata:    spec.SnapMeta{LastEventSeq: t.LastSeq},
	}
	if sn.ProfileLock.Bundles == nil {
		sn.ProfileLock.Bundles = []spec.PackagePin{}
	}
	if t.Spec.Project.Kind == "code" && (state == "finished" || state == "paused") {
		entries, err := workspace.ArchiveCode(ctx, m.codeSnapshotBlobs(t), ws)
		if err != nil {
			return nil, fmt.Errorf("archive private code workspace: %w", err)
		}
		return sn, m.st.PutCodeSnapshot(ctx, t, sn, entries)
	}
	return sn, m.st.PutSnapshot(ctx, sn, t.Spec.OrgUserID)
}

func (m *Manager) projectTask(ctx context.Context, id string, req spec.ProjectCheckpoint) (*store.Task, error) {
	if req.ExpectedRun < 1 || req.ExpectedRun > 2147483647 || !store.ValidID(req.ProjectID) ||
		!store.ValidID(req.IssueID) || !store.ValidID(req.AssignmentID) {
		return nil, bad("project_id, issue_id, assignment_id and a positive expected_run are required")
	}
	t, err := m.task(ctx, id)
	if err != nil {
		return nil, err
	}
	p := t.Spec.Project
	if p == nil || p.ProjectID != req.ProjectID || p.IssueID != req.IssueID || p.AssignmentID != req.AssignmentID {
		return nil, &Error{404, "not_found", "project task not found for the requested assignment"}
	}
	return t, nil
}

func wrongRun(t *store.Task, expected int) error {
	return &Error{409, "run_changed", fmt.Sprintf("task %s is in run %d, not %d", t.TaskID, t.Run, expected)}
}

// ProposeProject archives one review round without ending a live worker. A task that
// has already stopped supplies the immutable archive of the exact same run.
func (m *Manager) ProposeProject(ctx context.Context, id string, req spec.ProjectCheckpoint) (proposal *spec.ProjectProposal, err error) {
	if req.Round < 1 || req.Round > 2147483647 {
		return nil, bad("round must be a positive delivery round")
	}
	if req.ReportSeq != nil && (*req.ReportSeq < 1 || *req.ReportSeq > 2147483647) {
		return nil, bad("report_seq must be a positive event sequence when supplied")
	}
	defer m.lock(id)()
	t, err := m.projectTask(ctx, id, req)
	if err != nil {
		return nil, err
	}
	if t.Run != req.ExpectedRun {
		return nil, wrongRun(t, req.ExpectedRun)
	}
	if t.Spec.Project.Kind != "file" || (t.State != "running" && t.State != "paused" && t.State != "finished") {
		return nil, &Error{409, "invalid_state", "only a live or archived file task can propose a revision"}
	}
	p := proposalIdentity(t, req.Round)
	if req.ReportSeq != nil {
		p.ReportSeq = *req.ReportSeq
		proposal, err := m.sync.Propose(ctx, p, nil)
		return proposal, projectSyncError(err)
	}
	if existing, err := m.sync.FindProjectProposal(ctx, p); err == nil {
		if existing.ReportSeq == 0 {
			return existing, nil
		}
		return nil, bad("report_seq is required for a captured ready report")
	} else {
		var upstream *syncclient.APIError
		if !errors.As(err, &upstream) || upstream.Status != 404 {
			return nil, projectSyncError(err)
		}
	}
	var captured bool
	if err := m.st.DB.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM project_task_report_captures WHERE task_id=$1 AND run=$2)", id, t.Run).Scan(&captured); err != nil {
		return nil, err
	}
	if captured {
		return nil, bad("report_seq is required for a captured ready report")
	}
	if t.State != "running" {
		proposal, err := m.sync.Propose(ctx, p, nil)
		return proposal, projectSyncError(err)
	}
	r, err := m.runningRun(t)
	if err != nil {
		return nil, err
	}
	entries, err := m.checkpointEntries(ctx, t, r)
	if err != nil {
		return nil, err
	}
	proposal, err = m.sync.Propose(ctx, p, entries)
	return proposal, projectSyncError(err)
}

// captureFileReady saves the workspace belonging to this particular ready report before
// the event can reach bothost or a later input can reach the worker.
func (m *Manager) captureFileReady(taskID string, r *run, summary string, report map[string]any, ack bool) error {
	defer m.lock(taskID)()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	t, err := m.task(ctx, taskID)
	if err != nil {
		return err
	}
	if t.State != "running" || m.getRun(taskID) != r || r.stopping {
		return nil
	}
	r.inputMu.Lock()
	defer r.inputMu.Unlock()
	entries, err := m.checkpointEntries(ctx, t, r)
	if err != nil {
		return err
	}
	manifest, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	e := spec.Event{Type: "report", Summary: summary, Report: report, ReportCaptureID: newID("capture")}
	identifyEvent(t, &e)
	if err := m.st.AppendProjectReport(ctx, &e, manifest); err != nil {
		return err
	}
	m.eventSaved(t, e)
	if !ack {
		return nil
	}
	line, _ := json.Marshal(map[string]any{"type": "report_captured", "report_seq": e.Seq, "report_capture_id": e.ReportCaptureID})
	delivered := make(chan error, 1)
	go func() { delivered <- r.h.Send(line) }()
	select {
	case err := <-delivered:
		// A runner may deliberately exit after reporting. The durable report already has its whole file revision.
		if err != nil {
			select {
			case <-r.h.Exited():
				return nil
			default:
			}
		}
		return err
	case <-r.h.Exited():
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) checkpointEntries(ctx context.Context, t *store.Task, r *run) (entries []syncclient.Entry, err error) {
	collect := func() ([]syncclient.Entry, error) {
		return workspace.Archive(ctx, m.sync, projectUser(t), filepath.Join(r.dir, "workspace"))
	}
	select {
	case <-r.h.Exited():
		return collect()
	default:
	}
	if err := r.h.Freeze(ctx); err != nil {
		select {
		case <-r.h.Exited():
			return collect()
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
			return nil, fmt.Errorf("freeze project worker: %w", err)
		}
	}
	defer func() {
		thawCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		err = errors.Join(err, r.h.Thaw(thawCtx))
	}()
	return collect()
}

// RebaseProject keeps the original task, ticket, assignment and session. File tasks follow the
// registered head. Code tasks keep their private worktree and its original base revision.
func (m *Manager) RebaseProject(ctx context.Context, id string, req spec.ProjectCheckpoint, resumeOnly bool) (*store.Task, error) {
	defer m.lock(id)()
	t, err := m.projectTask(ctx, id, req)
	if err != nil {
		return nil, err
	}
	if t.Run == req.ExpectedRun+1 && t.ProjectRebaseFrom == req.ExpectedRun &&
		(t.State == "running" || t.State == "finished" || t.State == "paused") {
		return t, nil
	}
	if t.Run != req.ExpectedRun {
		return nil, wrongRun(t, req.ExpectedRun)
	}
	if t.State != "paused" && t.State != "finished" && (t.State != "running" || resumeOnly) {
		return nil, &Error{409, "invalid_state", "project task is " + t.State}
	}
	var snap *spec.Snapshot
	if t.State == "running" {
		r, err := m.runningRun(t)
		if err != nil {
			return nil, err
		}
		r.stopping = true
		if err := r.h.Stop(context.Background(), m.cfg.StopGrace); err != nil {
			r.stopping = false
			return nil, err
		}
		snap, err = m.finish(context.Background(), t, r, "paused", nil)
		if err != nil {
			return nil, err
		}
	} else {
		var owner string
		snap, owner, err = m.st.GetSnapshot(ctx, t.SnapshotID)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (snap.TaskID != t.TaskID ||
			snap.WorkspaceID != t.Spec.WorkspaceID || snap.SessionID != t.SessionID || owner != t.Spec.OrgUserID)) {
			return nil, &Error{404, "not_found", "project snapshot not found for the current task"}
		}
		if err != nil {
			return nil, err
		}
	}
	if err := m.loadProjectHead(ctx, t); err != nil {
		return nil, err
	}
	t.ProjectRebaseFrom = req.ExpectedRun
	if err := m.start(ctx, t, snap); err != nil {
		return nil, err
	}
	return t, nil
}
