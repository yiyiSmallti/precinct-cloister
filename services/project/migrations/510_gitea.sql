-- One upstream repository has exactly one owning project, including after a rename.
CREATE TABLE project_repos (
  project_id text NOT NULL REFERENCES projects(id),
  repo text NOT NULL,
  upstream_id bigint NOT NULL UNIQUE,
  reviewer text,
  PRIMARY KEY(project_id,repo)
);
CREATE TABLE gitea_oauth (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  ciphertext text NOT NULL
);
-- Claim before creating the upstream PR. Its webhook may precede the API response.
CREATE TABLE gitea_pulls (
  issue_id text NOT NULL REFERENCES issues(id),
  generation integer NOT NULL,
  ticket_id text NOT NULL,
  project_id text NOT NULL,
  repo text NOT NULL,
  branch text NOT NULL,
  pr integer,
  sha text,
  ci text,
  approval_key text,
  terminal text,
  cleanup_pending boolean NOT NULL DEFAULT false,
  PRIMARY KEY(issue_id,generation),
  UNIQUE(project_id,repo,pr),
  FOREIGN KEY(project_id,repo) REFERENCES project_repos(project_id,repo)
);
CREATE TABLE gitea_effects (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE gitea_deliveries (
  upstream_id bigint NOT NULL,
  delivery text NOT NULL,
  digest text NOT NULL,
  event text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(upstream_id,delivery)
);
CREATE TABLE gitea_authorizations (
  state text PRIMARY KEY, verifier text NOT NULL,
  expires timestamptz NOT NULL DEFAULT (now() + interval '10 minutes')
);
