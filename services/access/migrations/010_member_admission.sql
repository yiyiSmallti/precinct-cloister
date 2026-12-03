CREATE TABLE member_admissions (
  approval_id text PRIMARY KEY DEFAULT ('mad_' || replace(gen_random_uuid()::text, '-', '')),
  org_user_id text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('pending','approved','rejected','revoked')),
  invite_id text UNIQUE REFERENCES org_invites(invite_id),
  departure_count bigint NOT NULL CHECK (departure_count >= 0),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  requested_by text NOT NULL,
  decided_at timestamptz,
  decided_by text,
  UNIQUE (org_user_id, approval_id)
);
CREATE INDEX member_admissions_queue ON member_admissions(state, requested_at, approval_id);

ALTER TABLE web_sessions ADD COLUMN web_auth_method text;
ALTER TABLE web_sessions ADD COLUMN member_approval_id text,
  ADD FOREIGN KEY (org_user_id, member_approval_id) REFERENCES member_admissions(org_user_id, approval_id);
CREATE INDEX web_sessions_member_approval ON web_sessions(member_approval_id) WHERE member_approval_id IS NOT NULL;

-- Only Project in Gitea member-admission mode activates this baseline.
CREATE TABLE member_admission_baseline (
  singleton boolean PRIMARY KEY CHECK (singleton),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
