// Package spec holds the contracts v1 shapes the orchestrator reads and writes
// (task-spec, event, snapshot; contracts/v1/*.schema.json). Field names follow the schemas.
package spec

import "time"

type CloudEnvironment struct {
	ModelSource   string `json:"model_source,omitempty"`
	DeviceChannel string `json:"device_channel,omitempty"`
	Name          string `json:"name"`
	CPU           int    `json:"cpu"`
	MemoryGiB     int    `json:"memory_gib"`
	Runtime       string `json:"runtime"`
	Model         string `json:"model"`
	Effort        string `json:"effort"`
}

// TaskSpec is the bothost → orchestrator contract (task-spec.schema.json).
type TaskSpec struct {
	CloudEnvironment *CloudEnvironment `json:"cloud_environment,omitempty"`
	TaskID           string            `json:"task_id"`
	TicketID         string            `json:"ticket_id,omitempty"`
	OrgID            string            `json:"org_id"`
	OrgUserID        string            `json:"org_user_id"`
	WorkspaceID      string            `json:"workspace_id"`
	LeaseToken       string            `json:"lease_token"`
	Executor         ExecutorRef       `json:"executor"`
	Profile          string            `json:"profile"`
	DshVersion       string            `json:"dsh_version"`
	WorkspaceSource  WorkspaceSource   `json:"workspace_source"`
	SessionID        string            `json:"session_id,omitempty"`
	Prompt           string            `json:"prompt"`
	Attachments      []FileRef         `json:"attachments,omitempty"`
	MandateRef       map[string]any    `json:"mandate_ref"`
	EnvPolicy        string            `json:"env_policy"`
	Tokens           Tokens            `json:"tokens"`
	Limits           Limits            `json:"limits"`
	DataClass        string            `json:"data_class"`
	CreatedAt        string            `json:"created_at,omitempty"`
	Project          *ProjectTask      `json:"project,omitempty"`
}

// ProjectTask binds a cloud worker to the Issue dispatch and its assigned engine worker.
type ProjectTask struct {
	ProjectID    string `json:"project_id"`
	IssueID      string `json:"issue_id"`
	AssignmentID string `json:"assignment_id"`
	Generation   int    `json:"generation"`
	Kind         string `json:"kind"`
	Repo         string `json:"repo,omitempty"`
}

type ProjectCheckpoint struct {
	ProjectID    string `json:"project_id"`
	IssueID      string `json:"issue_id"`
	AssignmentID string `json:"assignment_id"`
	ExpectedRun  int    `json:"expected_run"`
	Round        int    `json:"round,omitempty"`
	ReportSeq    *int   `json:"report_seq,omitempty"`
}

type ProjectProposal struct {
	ProposalID      string `json:"proposal_id"`
	ProjectID       string `json:"project_id"`
	WorkspaceID     string `json:"workspace_id"`
	IssueID         string `json:"issue_id"`
	TaskID          string `json:"task_id"`
	AssignmentID    string `json:"assignment_id"`
	TicketID        string `json:"ticket_id"`
	OrgUserID       string `json:"org_user_id"`
	Generation      int    `json:"generation"`
	Run             int    `json:"run"`
	Round           int    `json:"round"`
	Parent          int    `json:"parent"`
	State           string `json:"state"`
	Revision        *int   `json:"revision"`
	ReportSeq       int    `json:"report_seq,omitempty"`
	ReportCaptureID string `json:"report_capture_id,omitempty"`
}

type ExecutorRef struct {
	Kind       string `json:"kind"`
	Tier       string `json:"tier,omitempty"`
	ExecutorID string `json:"executor_id,omitempty"`
}

type WorkspaceSource struct {
	Kind        string `json:"kind"` // sync | snapshot
	WorkspaceID string `json:"workspace_id,omitempty"`
	Revision    int    `json:"revision,omitempty"`
	SnapshotID  string `json:"snapshot_id,omitempty"`
}

type Tokens struct {
	GatewayKeyRef  string          `json:"gateway_key_ref"`
	BusinessTokens []BusinessToken `json:"business_tokens"`
}

type BusinessToken struct {
	Scope string `json:"scope"`
	TTLs  int    `json:"ttl_s"`
}

type Limits struct {
	WallClockS  int     `json:"wall_clock_s,omitempty"`
	IdleTimeout int     `json:"idle_timeout_s,omitempty"`
	Tokens      int     `json:"tokens,omitempty"`
	Cost        float64 `json:"cost,omitempty"`
}

type FileRef struct {
	Path   string `json:"path"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Event is a discrete task progress event (event.schema.json).
type Event struct {
	TaskID          string         `json:"task_id"`
	TicketID        string         `json:"ticket_id,omitempty"`
	Seq             int            `json:"seq"`
	TS              string         `json:"ts"`
	Type            string         `json:"type"`
	Summary         string         `json:"summary"`
	DshEventRef     string         `json:"dsh_event_ref,omitempty"`
	Approval        map[string]any `json:"approval,omitempty"`
	Question        map[string]any `json:"question,omitempty"`
	Tool            map[string]any `json:"tool,omitempty"`
	SnapshotID      string         `json:"snapshot_id,omitempty"`
	Error           *EventError    `json:"error,omitempty"`
	Run             int            `json:"run,omitempty"`
	Report          map[string]any `json:"report,omitempty"`
	ReportCaptureID string         `json:"report_capture_id,omitempty"`
}

type EventError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// EventTypes are the values event.schema.json allows for type.
var EventTypes = map[string]bool{
	"started": true, "progress": true, "waiting": true, "approval_request": true, "question": true, "blocked": true,
	"paused": true, "resumed": true, "finished": true, "failed": true, "dropped": true,
}

// Snapshot is the state written back to sync when a task pauses or ends (snapshot.schema.json).
type Snapshot struct {
	SnapshotID     string           `json:"snapshot_id"`
	TaskID         string           `json:"task_id"`
	WorkspaceID    string           `json:"workspace_id"`
	Revision       int              `json:"revision"`
	SessionID      string           `json:"session_id"`
	CreatedAt      string           `json:"created_at"`
	SessionFiles   []FileRef        `json:"session_files"`
	ProfileLock    ProfileLock      `json:"profile_lock"`
	Metadata       SnapMeta         `json:"metadata"`
	ProjectArchive *ProjectProposal `json:"project_archive,omitempty"`
}

// CodeWorkspaceEntry is private snapshot metadata. These entries never become project revisions.
type CodeWorkspaceEntry struct {
	Path   string `json:"path"`
	Kind   string `json:"kind"`
	Mode   uint32 `json:"mode"`
	SHA256 string `json:"sha256,omitempty"`
	Size   int64  `json:"size,omitempty"`
	Target string `json:"target,omitempty"`
}

type ProfileLock struct {
	Profile    string       `json:"profile"`
	DshVersion string       `json:"dsh_version"`
	Bundles    []PackagePin `json:"bundles"`
}

type PackagePin struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type SnapMeta struct {
	TokensUsed   int     `json:"tokens_used,omitempty"`
	Cost         float64 `json:"cost,omitempty"`
	LastEventSeq int     `json:"last_event_seq"`
}

// Holder is a lease holder (lease.schema.json#/properties/holder).
type Holder struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

// Now is the timestamp format used in all contracts.
func Now() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }
