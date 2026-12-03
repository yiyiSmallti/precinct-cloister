-- ADR 0008: the base branch a human-opened PR was discovered against. A Gitea PR's target can be
-- edited after opening, so every snapshot re-checks it instead of trusting the discovery-time proof.
ALTER TABLE gitea_pulls ADD COLUMN base text;
