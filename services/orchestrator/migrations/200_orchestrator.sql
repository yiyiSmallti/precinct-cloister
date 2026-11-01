-- services/orchestrator (SPEC 3.4). Same database as access and sync; file names are unique across services.

CREATE TABLE tasks (
  task_id        text PRIMARY KEY,
  org_user_id    text NOT NULL,
  workspace_id   text NOT NULL,
  -- TaskSpec as received, including the task's lease token (needed to write the workspace back).
  spec           jsonb NOT NULL,
  -- Lease holder that gets the workspace back when the task pauses or ends (the dispatching device).
  return_to      jsonb,
  state          text NOT NULL CHECK (state IN ('pending', 'running', 'paused', 'finished', 'failed', 'cancelled')),
  session_id     text NOT NULL,
  base_revision  integer NOT NULL DEFAULT 0,
  run            integer NOT NULL DEFAULT 0,
  snapshot_id    text,
  last_event_seq integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_user ON tasks(org_user_id);

CREATE TABLE task_events (
  task_id text NOT NULL REFERENCES tasks(task_id),
  seq     integer NOT NULL,
  event   jsonb NOT NULL,
  PRIMARY KEY (task_id, seq)
);

CREATE TABLE task_snapshots (
  snapshot_id text PRIMARY KEY,
  task_id     text NOT NULL REFERENCES tasks(task_id),
  org_user_id text NOT NULL,
  snapshot    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
