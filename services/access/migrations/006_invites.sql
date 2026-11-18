-- Invite codes (POST /v1/admin/invites): an organization without WeCom sign-in (no trusted domain, e.g. a smart bot
-- only) adds members by handing each one a single-use code. The code itself is never stored, only its SHA-256.
CREATE TABLE org_invites (
  invite_id      text PRIMARY KEY,
  code_hash      text NOT NULL UNIQUE,
  org_user_id    text NOT NULL,
  display_name   text NOT NULL,
  department     text NOT NULL DEFAULT '',
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  used_by_device text,
  revoked_at     timestamptz
);
CREATE INDEX org_invites_user ON org_invites(org_user_id);
