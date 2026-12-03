-- Keep v0.1.4 enrollment history for the Access baseline. A member proof must
-- never be interpreted as a device registration by a previous Project binary.
CREATE TABLE project_member_enrollments (
  token_hash text PRIMARY KEY,
  proof_hash text NOT NULL UNIQUE,
  forge_uid text NOT NULL,
  org_user_id text NOT NULL,
  return_to text NOT NULL,
  mcp_attempt text,
  invite_id text REFERENCES org_invites(invite_id),
  approval_id text,
  departure_count bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours'),
  FOREIGN KEY (org_user_id, approval_id) REFERENCES member_admissions(org_user_id, approval_id)
);
CREATE INDEX project_member_enrollments_expiry ON project_member_enrollments(expires_at);
