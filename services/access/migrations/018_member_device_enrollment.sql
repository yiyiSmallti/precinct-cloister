-- API 1.15.0: Gitea accounts for invited members, per-device Gitea tokens, and device enrollment codes.
-- Keeps _compat.py compatibility (no REFERENCES, no CHECK, simple DEFAULT values).

-- The password Cloister created the account with, sealed with CLOISTER_KEK: Gitea mints access tokens only for
-- basic auth as the user. NULL for accounts made before 1.15.0 (reset on first use).
ALTER TABLE forge_member_mappings ADD COLUMN IF NOT EXISTS password_enc text;

-- A member who joined with an invite and still needs a Gitea account; access retries until it has one.
CREATE TABLE IF NOT EXISTS forge_provision_jobs (
  org_user_id     text PRIMARY KEY,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- The Gitea token each device holds (by name only, never the token): revoked when the device is.
CREATE TABLE IF NOT EXISTS forge_device_tokens (
  device_id   text PRIMARY KEY,
  org_user_id text NOT NULL,
  gitea_login text NOT NULL,
  token_name  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Single-use codes an approved device issues for another Alcove device of the same member (hash only).
CREATE TABLE IF NOT EXISTS device_enrollments (
  code_hash        text PRIMARY KEY,
  enrollment_id    text NOT NULL UNIQUE,
  org_user_id      text NOT NULL,
  issuer_device_id text NOT NULL,
  mesh_device_id   text NOT NULL,
  mesh_public_key  text NOT NULL,
  name             text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz,
  used_by_device   text
);
CREATE INDEX IF NOT EXISTS device_enrollments_user_idx ON device_enrollments(org_user_id);
