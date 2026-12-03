-- ADR 0008: Issue dependencies, the awaiting_start state and proposals.
ALTER TABLE issues DROP CONSTRAINT IF EXISTS issues_state_check;
ALTER TABLE issues ADD CONSTRAINT issues_state_check
  CHECK (state IN ('proposed','pending','assigned','awaiting','running','waiting','blocked','review','completed','closed'));
ALTER TABLE issues ADD COLUMN parent text REFERENCES issues(id);
ALTER TABLE issues ADD COLUMN blocked_by jsonb NOT NULL DEFAULT '[]';
ALTER TABLE issues ADD COLUMN blocked_reason text;
ALTER TABLE issues ADD COLUMN proposed_by text;
CREATE INDEX issues_parent ON issues(parent) WHERE parent IS NOT NULL;
