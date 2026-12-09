-- Pre-merge PR preview gate records. Only deliveries whose head SHA has both
-- CI success and review approval may become ready; new commits, rejections,
-- merges, and closures revoke the previous target.
CREATE TABLE IF NOT EXISTS delivery_previews (
  delivery_id  text PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
  project_id   text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_id     text NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  repo         text NOT NULL,
  pr           int  NOT NULL,
  sha          text NOT NULL,
  target_id    text NOT NULL UNIQUE,
  state        text NOT NULL CHECK (state IN ('ready', 'revoked')),
  preview_url  text,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);

CREATE INDEX IF NOT EXISTS delivery_previews_issue_state_idx
  ON delivery_previews (project_id, issue_id, state);

CREATE INDEX IF NOT EXISTS delivery_previews_repo_pr_sha_idx
  ON delivery_previews (repo, pr, sha);
