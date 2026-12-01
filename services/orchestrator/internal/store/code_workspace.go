package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
)

// PutCodeSnapshot publishes the session snapshot and private worktree manifest together.
func (s *Store) PutCodeSnapshot(ctx context.Context, t *Task, sn *spec.Snapshot, entries []spec.CodeWorkspaceEntry) error {
	snapshot, err := json.Marshal(sn)
	if err != nil {
		return err
	}
	manifest, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	p := t.Spec.Project
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, insertSnapshot, sn.SnapshotID, t.TaskID, t.Spec.OrgUserID, snapshot); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO code_workspace_snapshots(snapshot_id, project_id, assignment_id, run, entries)
			VALUES ($1, $2, $3, $4, $5)`, sn.SnapshotID, p.ProjectID, p.AssignmentID, t.Run, manifest)
		return err
	})
}

func (s *Store) CodeSnapshot(ctx context.Context, t *Task, snapshotID string, run int) ([]spec.CodeWorkspaceEntry, error) {
	p := t.Spec.Project
	var manifest []byte
	err := s.DB.QueryRow(ctx, `SELECT w.entries FROM code_workspace_snapshots w JOIN task_snapshots sn USING (snapshot_id)
		WHERE w.snapshot_id=$1 AND sn.task_id=$2 AND sn.org_user_id=$3
		  AND w.project_id=$4 AND w.assignment_id=$5 AND w.run=$6`,
		snapshotID, t.TaskID, t.Spec.OrgUserID, p.ProjectID, p.AssignmentID, run).Scan(&manifest)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var entries []spec.CodeWorkspaceEntry
	if err := json.Unmarshal(manifest, &entries); err != nil {
		return nil, err
	}
	return entries, nil
}
