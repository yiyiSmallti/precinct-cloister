-- ADR 0008: organization knowledge pending revisions in the org:knowledge namespace.
-- content is the full new content of target; recorded_at_write is the target's version
-- when the revision was submitted, so the review card can say it changed since.
CREATE TABLE knowledge_revisions (
  id text PRIMARY KEY,
  target text NOT NULL,
  content text NOT NULL,
  reason text NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','approved','rejected')),
  author text NOT NULL,
  version_at_write integer,
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE knowledge_targets (
  target text PRIMARY KEY,
  content text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);
