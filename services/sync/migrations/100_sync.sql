-- services/sync (SPEC 3.2). Runs after the access migrations (001_*) in the same database:
-- org_token checks read access's devices table, and lease.changed goes out through device_events.

-- Blob bytes live in the blob store (CLOISTER_BLOB_DIR), stored once per sha256.
-- blob_refs is the per-user namespace: a user sees and references only blobs they uploaded.
CREATE TABLE blobs (
  sha256      text PRIMARY KEY,
  size        bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE blob_refs (
  org_user_id text NOT NULL,
  sha256      text NOT NULL REFERENCES blobs(sha256),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, sha256)
);

-- Single-writer leases. Every write to a workspace locks its lease row, which also serializes writers.
CREATE TABLE leases (
  org_user_id  text NOT NULL,
  resource     text NOT NULL,
  generation   integer NOT NULL,
  holder       jsonb NOT NULL,
  state        text NOT NULL CHECK (state IN ('held', 'released', 'expired', 'reclaimed')),
  token_hash   text,
  acquired_at  timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  ttl_s        integer NOT NULL,
  reclaimed_by text,
  PRIMARY KEY (org_user_id, resource)
);

CREATE TABLE revisions (
  org_user_id      text NOT NULL,
  workspace_id     text NOT NULL,
  revision         integer NOT NULL,
  parent           integer NOT NULL,
  author           jsonb NOT NULL,
  lease_generation integer NOT NULL,
  entries          jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, workspace_id, revision)
);

-- Segment bytes are stored in the blob store by sha256 (not exposed through the blob API).
CREATE TABLE stream_segments (
  org_user_id  text NOT NULL,
  workspace_id text NOT NULL,
  stream       text NOT NULL,
  idx          integer NOT NULL,
  off          bigint NOT NULL,
  length       integer NOT NULL,
  sha256       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, workspace_id, stream, idx)
);

CREATE TABLE bot_change_heads (
  org_user_id text PRIMARY KEY,
  last_seq    bigint NOT NULL DEFAULT 0
);
CREATE TABLE bot_changes (
  org_user_id text NOT NULL,
  seq         bigint NOT NULL,
  change      jsonb NOT NULL,
  PRIMARY KEY (org_user_id, seq)
);
