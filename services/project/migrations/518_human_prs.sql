-- ADR 0008: members open the PR themselves; rows discovered from webhooks carry opened_by_human
-- so the machine-identity checks (bot author, cloister marker) do not apply to them.
ALTER TABLE gitea_pulls ADD COLUMN opened_by_human boolean NOT NULL DEFAULT false;
