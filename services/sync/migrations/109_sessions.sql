-- services/sync: the organization's session repository (ADR 0013 第 6 节, S2). Tables and indexes only.
-- A session is one conversation in an organization workspace, uploaded by the device that ran it: its manifest here,
-- its events as append-only JSONL segments in the blob store (like stream_segments), the text to search by, and the
-- attachments it refers to. The first (member, device) that writes a session is its only writer.
CREATE TABLE sessions (
  id            text PRIMARY KEY,
  member        text NOT NULL,
  device        text NOT NULL,
  workspace_id  text NOT NULL,
  project_id    text,
  issue_id      text,
  -- The project the session counts under for who may read it: project_id, else the Issue's project, else the project
  -- whose code workspace workspace_id is. Worked out when the manifest is written.
  scope_project text,
  kind          text NOT NULL,
  runtime       text NOT NULL,
  executor      text NOT NULL,
  mode          text NOT NULL,
  model         text,
  title         text,
  -- The manifest as the writer last sent it (snake_case, contract api#/$defs/session_manifest).
  manifest      jsonb NOT NULL,
  status        text NOT NULL,
  usage         jsonb,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  -- Number of events (the last seq) and their bytes as stored.
  length        bigint NOT NULL DEFAULT 0,
  bytes         bigint NOT NULL DEFAULT 0,
  -- The last compaction or report, as text.
  summary       text,
  ner_state     text NOT NULL CHECK (ner_state IN ('done', 'skipped')),
  ner_hits      jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- Set when the events, attachments and search text were removed (retention or an administrator); the row is the stub.
  purged_at     timestamptz,
  purge_reason  text CHECK (purge_reason IN ('retention', 'admin'))
);
CREATE INDEX sessions_member ON sessions (member, started_at DESC);
CREATE INDEX sessions_scope ON sessions (scope_project, issue_id);
CREATE INDEX sessions_workspace ON sessions (workspace_id);
CREATE INDEX sessions_started ON sessions (started_at DESC);
CREATE INDEX sessions_retention ON sessions (ended_at) WHERE purged_at IS NULL AND ended_at IS NOT NULL;

-- Same shape as stream_segments, counted in events: off is the session length before the segment, length its events.
-- segment_id is the client's idempotency key (<session>:<first seq>-<last seq>:<sha256 of its body>); request_sha256 is
-- of the body as received, sha256 of the bytes stored (they differ when server-side NER masked something).
CREATE TABLE session_segments (
  session_id     text NOT NULL REFERENCES sessions(id),
  idx            integer NOT NULL,
  off            bigint NOT NULL,
  length         integer NOT NULL,
  bytes          integer NOT NULL,
  sha256         text NOT NULL,
  segment_id     text NOT NULL,
  first_seq      bigint NOT NULL,
  last_seq       bigint NOT NULL,
  request_sha256 text NOT NULL,
  ner            boolean NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, idx),
  UNIQUE (session_id, segment_id)
);
CREATE INDEX session_segments_offset ON session_segments (session_id, off);
CREATE INDEX session_segments_sha ON session_segments (sha256);

-- Attachments an event refers to (full tool results, diffs), uploaded through the member's blob API.
CREATE TABLE session_artifacts (
  session_id text NOT NULL REFERENCES sessions(id),
  seq        bigint NOT NULL,
  kind       text NOT NULL,
  sha256     text NOT NULL,
  size       bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq, sha256)
);
CREATE INDEX session_artifacts_sha ON session_artifacts (sha256);

-- Plain text to search by: messages, tool names and arguments, reports and compaction summaries, one row per event.
CREATE TABLE session_text (
  session_id text NOT NULL REFERENCES sessions(id),
  seq        bigint NOT NULL,
  kind       text NOT NULL,
  text       text NOT NULL,
  PRIMARY KEY (session_id, seq)
);
