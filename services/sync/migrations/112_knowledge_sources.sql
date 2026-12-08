-- services/sync: sessions as sources of organization knowledge (ADR 0013 第 8 节, S4). Additive only: a nullable column,
-- two new tables and an index.
--
-- sessions.summary_seq: where the session's summary (its last compaction or report) sits, so the org bot, which reads
-- summaries and not events, can name the range it drew from.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS summary_seq bigint;

-- A member's 「提为知识」: a range of one session they may read in full, the excerpt taken from its stored (masked)
-- text, the knowledge entry they mean and their note. The org bot drafts the revision from it; revision is set once it
-- did. Nothing here is knowledge.
CREATE TABLE IF NOT EXISTS knowledge_suggestions (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  from_seq bigint NOT NULL,
  to_seq bigint NOT NULL,
  target text NOT NULL,
  note text,
  excerpt text NOT NULL,
  member text NOT NULL,
  revision text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Where a revision came from: a session's range and the excerpt reviewers see. The excerpt is copied at write time from
-- the session's stored text (the summary or report the org bot read, or the member's suggestion), never from what the
-- bot claims, so a reviewer who may not open the session still sees what it was drawn from.
CREATE TABLE IF NOT EXISTS knowledge_revision_sources (
  revision_id text NOT NULL REFERENCES knowledge_revisions(id),
  ord integer NOT NULL,
  session_id text NOT NULL,
  from_seq bigint NOT NULL,
  to_seq bigint NOT NULL,
  excerpt text NOT NULL,
  suggestion_id text,
  PRIMARY KEY (revision_id, ord)
);
CREATE INDEX IF NOT EXISTS knowledge_revision_sources_session ON knowledge_revision_sources(session_id);
