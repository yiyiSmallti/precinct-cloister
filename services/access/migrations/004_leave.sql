-- Leaving the organization (PRD F7).

-- Set when a member leaves or is removed; joining again clears it.
ALTER TABLE users ADD COLUMN left_at timestamptz;

-- The departure that revoked a device (leave_jobs.job_id). Only such a device may fetch the member's export; one
-- revoked earlier on its own (lost, stolen) may not.
ALTER TABLE devices ADD COLUMN leave_job text;

-- What is still to be done to a departed member's cloud data, by the policy that applied when they left
-- (memory.on_leave). Access writes the job with the departure; the bot host carries it out.
CREATE TABLE leave_jobs (
  job_id      text PRIMARY KEY,
  org_user_id text NOT NULL,
  mode        text NOT NULL CHECK (mode IN ('destroy', 'export_then_destroy')),
  requested_by text NOT NULL,
  state       text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
  attempts    integer NOT NULL DEFAULT 0,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz
);
CREATE INDEX leave_jobs_pending ON leave_jobs(created_at) WHERE state = 'pending';

-- The export made before destroying (mode export_then_destroy): the member's bot records as JSON, and their bot
-- workspace (the engine's SQLite and dsh home) as a gzipped tar when the orchestrator has one. It is the member's:
-- one of the devices the departure revoked fetches it with its last refresh token; an administrator reads it only
-- when policy memory.admin_access is `read`, and deletes it when it is no longer needed.
CREATE TABLE leave_exports (
  org_user_id text PRIMARY KEY,
  job_id      text NOT NULL,
  export      jsonb NOT NULL,
  workspace   bytea,
  created_at  timestamptz NOT NULL DEFAULT now()
);
