ALTER TABLE project_web_forge_logins ADD COLUMN mcp_attempt text;

CREATE TABLE project_browser_enrollments (
  token_hash text PRIMARY KEY,
  proof_hash text NOT NULL UNIQUE,
  forge_uid text NOT NULL,
  org_user_id text NOT NULL,
  return_to text NOT NULL,
  mcp_attempt text,
  invite_id text REFERENCES org_invites(invite_id),
  device_id text UNIQUE REFERENCES devices(device_id),
  departure_count bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours')
);
CREATE INDEX project_browser_enrollments_expiry ON project_browser_enrollments(expires_at);
CREATE INDEX leave_jobs_browser_enrollment_member ON leave_jobs(org_user_id);
