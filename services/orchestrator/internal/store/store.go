// Package store keeps orchestrator state in the shared Cloister Postgres: tasks, their events and snapshots.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
)

type Store struct{ DB *pgxpool.Pool }

var ErrNotFound = errors.New("not found")

func Open(ctx context.Context, url string) (*Store, error) {
	p, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	return &Store{DB: p}, p.Ping(ctx)
}

// Migrate applies dir/*.sql once each, under the same lock and bookkeeping table as the TS services
// (services/access/src/db.ts), so file names must be unique across services.
func (s *Store) Migrate(ctx context.Context, dir string) error {
	c, err := s.DB.Acquire(ctx)
	if err != nil {
		return err
	}
	defer c.Release()
	if _, err := c.Exec(ctx, "SELECT pg_advisory_lock(727001)"); err != nil {
		return err
	}
	defer c.Exec(context.Background(), "SELECT pg_advisory_unlock(727001)")
	if _, err := c.Exec(ctx, "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"); err != nil {
		return err
	}
	files, err := filepath.Glob(filepath.Join(dir, "*.sql"))
	if err != nil {
		return err
	}
	sort.Strings(files)
	for _, f := range files {
		name := filepath.Base(f)
		var one int
		if err := c.QueryRow(ctx, "SELECT 1 FROM schema_migrations WHERE name = $1", name).Scan(&one); err == nil {
			continue
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		sql, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		tx, err := c.Begin(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, string(sql)); err != nil {
			tx.Rollback(ctx)
			return fmt.Errorf("%s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO schema_migrations(name) VALUES ($1)", name); err != nil {
			tx.Rollback(ctx)
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
	}
	return nil
}

// Task is the orchestrator's record of one task across its runs.
type Task struct {
	TaskID     string        `json:"task_id"`
	Spec       spec.TaskSpec `json:"spec"`
	ReturnTo   *spec.Holder  `json:"return_to,omitempty"`
	State      string        `json:"state"` // pending running paused finished failed cancelled
	SessionID  string        `json:"session_id"`
	BaseRev    int           `json:"base_revision"` // revision the current run started from
	Run        int           `json:"run"`
	SnapshotID string        `json:"snapshot_id,omitempty"`
	LastSeq    int           `json:"last_event_seq"`
	UpdatedAt  time.Time     `json:"updated_at"`
}

// TaskState is the public view (api#/$defs/task_state).
func (t *Task) TaskState() map[string]any {
	m := map[string]any{
		"task_id": t.TaskID, "workspace_id": t.Spec.WorkspaceID, "state": t.State, "last_event_seq": t.LastSeq,
		"updated_at": t.UpdatedAt.UTC().Format("2006-01-02T15:04:05.000Z"), "session_id": t.SessionID,
	}
	if t.Spec.TicketID != "" {
		m["ticket_id"] = t.Spec.TicketID
	}
	if t.Spec.Executor.Tier != "" {
		m["tier"] = t.Spec.Executor.Tier
	}
	if t.SnapshotID != "" {
		m["snapshot_id"] = t.SnapshotID
	}
	return m
}

func (s *Store) PutTask(ctx context.Context, t *Task) error {
	t.UpdatedAt = time.Now()
	sp, _ := json.Marshal(t.Spec)
	rt, _ := json.Marshal(t.ReturnTo)
	// last_event_seq is owned by AppendEvent and never written here.
	_, err := s.DB.Exec(ctx, `INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, return_to, state, session_id, base_revision, run, snapshot_id, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULLIF($10, ''), $11)
		ON CONFLICT (task_id) DO UPDATE SET spec = EXCLUDED.spec, return_to = EXCLUDED.return_to, state = EXCLUDED.state, session_id = EXCLUDED.session_id,
		  base_revision = EXCLUDED.base_revision, run = EXCLUDED.run, snapshot_id = EXCLUDED.snapshot_id, updated_at = EXCLUDED.updated_at`,
		t.TaskID, t.Spec.OrgUserID, t.Spec.WorkspaceID, sp, rt, t.State, t.SessionID, t.BaseRev, t.Run, t.SnapshotID, t.UpdatedAt)
	return err
}

func (s *Store) GetTask(ctx context.Context, id string) (*Task, error) {
	var t Task
	var sp, rt []byte
	var snap *string
	err := s.DB.QueryRow(ctx, `SELECT task_id, spec, return_to, state, session_id, base_revision, run, snapshot_id, last_event_seq, updated_at FROM tasks WHERE task_id = $1`, id).
		Scan(&t.TaskID, &sp, &rt, &t.State, &t.SessionID, &t.BaseRev, &t.Run, &snap, &t.LastSeq, &t.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(sp, &t.Spec)
	_ = json.Unmarshal(rt, &t.ReturnTo)
	if snap != nil {
		t.SnapshotID = *snap
	}
	return &t, nil
}

// FailRunning marks tasks that were running in a previous orchestrator process as failed.
func (s *Store) FailRunning(ctx context.Context) ([]string, error) {
	rows, err := s.DB.Query(ctx, "UPDATE tasks SET state = 'failed', updated_at = now() WHERE state IN ('pending', 'running') RETURNING task_id")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// AppendEvent assigns the task's next seq to e and stores it, atomically.
func (s *Store) AppendEvent(ctx context.Context, e *spec.Event) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, "UPDATE tasks SET last_event_seq = last_event_seq + 1 WHERE task_id = $1 RETURNING last_event_seq", e.TaskID).Scan(&e.Seq); err != nil {
			return err
		}
		b, _ := json.Marshal(e)
		if _, err := tx.Exec(ctx, "INSERT INTO task_events(task_id, seq, event) VALUES ($1, $2, $3)", e.TaskID, e.Seq, b); err != nil {
			return err
		}
		// Sent on commit: bothost pushes the new events to the user's devices (task.event).
		_, err := tx.Exec(ctx, "SELECT pg_notify('cloister_task_events', $1)", e.TaskID)
		return err
	})
}

func (s *Store) Events(ctx context.Context, taskID string, after, limit int) ([]spec.Event, error) {
	rows, err := s.DB.Query(ctx, "SELECT event FROM task_events WHERE task_id = $1 AND seq > $2 ORDER BY seq LIMIT $3", taskID, after, limit)
	if err != nil {
		return nil, err
	}
	out := []spec.Event{}
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		var e spec.Event
		_ = json.Unmarshal(b, &e)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) PutSnapshot(ctx context.Context, sn *spec.Snapshot, orgUserID string) error {
	b, _ := json.Marshal(sn)
	_, err := s.DB.Exec(ctx, "INSERT INTO task_snapshots(snapshot_id, task_id, org_user_id, snapshot) VALUES ($1, $2, $3, $4)", sn.SnapshotID, sn.TaskID, orgUserID, b)
	return err
}

func (s *Store) GetSnapshot(ctx context.Context, id string) (*spec.Snapshot, string, error) {
	var b []byte
	var user string
	err := s.DB.QueryRow(ctx, "SELECT snapshot, org_user_id FROM task_snapshots WHERE snapshot_id = $1", id).Scan(&b, &user)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", ErrNotFound
	}
	if err != nil {
		return nil, "", err
	}
	var sn spec.Snapshot
	return &sn, user, json.Unmarshal(b, &sn)
}

// ValidID matches common.schema.json#/$defs/id.
func ValidID(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for i, r := range s {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'
		if i > 0 && strings.ContainsRune("._:@-", r) {
			ok = true
		}
		if !ok {
			return false
		}
	}
	return true
}
