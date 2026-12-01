-- Code working trees have their own manifest, bound to a single task snapshot.
CREATE TABLE code_workspace_snapshots (
  snapshot_id text PRIMARY KEY REFERENCES task_snapshots(snapshot_id) ON DELETE CASCADE,
  project_id text NOT NULL,
  assignment_id text NOT NULL,
  run integer NOT NULL CHECK (run > 0),
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array')
);
