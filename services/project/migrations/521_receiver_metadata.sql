-- Receiver metadata and soft-revocation so members can inspect and remove
-- their bound dispatch receivers in the web board without breaking historical FK references.
ALTER TABLE project_dispatch_receivers ADD COLUMN created_at timestamptz;
ALTER TABLE project_dispatch_receivers ADD COLUMN last_seen_at timestamptz;
ALTER TABLE project_dispatch_receivers ADD COLUMN label text;
ALTER TABLE project_dispatch_receivers ADD COLUMN kind text;
ALTER TABLE project_dispatch_receivers ADD COLUMN revoked_at timestamptz;

CREATE INDEX IF NOT EXISTS project_dispatch_receivers_owner ON project_dispatch_receivers (owner_id, last_seen_at);
