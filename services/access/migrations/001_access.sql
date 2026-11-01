-- Access layer schema (C1). Applied by src/db.ts at startup; idempotent.
CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS users (
  org_user_id   text PRIMARY KEY,
  display_name  text NOT NULL,
  department    text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devices (
  device_id      text PRIMARY KEY,
  org_user_id    text NOT NULL REFERENCES users(org_user_id),
  name           text NOT NULL,
  platform       text NOT NULL,
  client_version text,
  state          text NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'revoked')),
  registered_at  timestamptz NOT NULL DEFAULT now(),
  approved_at    timestamptz,
  decided_by     text
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(org_user_id);
CREATE INDEX IF NOT EXISTS devices_state ON devices(state);

-- Only the SHA-256 of a refresh token is stored. A token is single use: rotation marks it used.
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash  text PRIMARY KEY,
  device_id   text NOT NULL REFERENCES devices(device_id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS refresh_tokens_device ON refresh_tokens(device_id);

-- Workspace keys, encrypted at rest with the deployment KEK (AES-256-GCM).
CREATE TABLE IF NOT EXISTS workspace_keys (
  org_user_id  text NOT NULL REFERENCES users(org_user_id),
  key_version  integer NOT NULL,
  key_enc      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  retired_at   timestamptz,
  PRIMARY KEY (org_user_id, key_version)
);

-- One row per policy level target. version is the org-wide policy_version at which this layer last changed.
CREATE TABLE IF NOT EXISTS policy_layers (
  level       text NOT NULL CHECK (level IN ('edition', 'department', 'user')),
  target      text NOT NULL,
  version     integer NOT NULL,
  rules       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL,
  PRIMARY KEY (level, target)
);
CREATE SEQUENCE IF NOT EXISTS policy_version_seq;

-- Pending OAuth round trips: state -> where to send the client back.
CREATE TABLE IF NOT EXISTS oauth_states (
  state            text PRIMARY KEY,
  client_redirect  text NOT NULL,
  client_state     text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit (
  id      text PRIMARY KEY,
  ts      timestamptz NOT NULL,
  actor   text NOT NULL,
  action  text NOT NULL,
  record  jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor, ts);
CREATE INDEX IF NOT EXISTS audit_action ON audit(action, ts);

-- Device event stream (SSE). Kept for Last-Event-ID replay; NOTIFY cloister_events carries the id.
CREATE TABLE IF NOT EXISTS device_events (
  id         bigserial PRIMARY KEY,
  device_id  text NOT NULL,
  event      jsonb NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_events_device ON device_events(device_id, id);
