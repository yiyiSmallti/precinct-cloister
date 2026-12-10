-- Receiver metadata and soft-revocation so members can inspect and remove
-- their bound dispatch receivers in the web board without breaking historical FK references.
ALTER TABLE project_dispatch_receivers
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS label text,
  ADD COLUMN IF NOT EXISTS kind text,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

CREATE INDEX IF NOT EXISTS project_dispatch_receivers_owner
  ON project_dispatch_receivers (owner_id, last_seen_at DESC)
  WHERE revoked_at IS NULL;
