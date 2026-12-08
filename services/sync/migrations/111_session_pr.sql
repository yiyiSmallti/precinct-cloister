-- services/sync: the last pull request a session's events named (an artifact of kind pr), so the board can list a
-- session's PR and filter on it without reading its events (ADR 0013 第 6 节「看板上怎么看」, S3). Additive: a nullable
-- column. A purged session keeps it with its other links.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pr jsonb;
