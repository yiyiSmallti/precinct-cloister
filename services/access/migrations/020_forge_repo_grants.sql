-- Write permission on project-bound Gitea repositories for members' accounts (API 1.16.0), only where the site turns
-- it on (CLOISTER_GITEA_GRANT_PROJECT_WRITE=true). One row per repository and account Cloister has looked after:
-- granted is true when Cloister added the collaborator and so takes it back; false when a person had already given
-- the account access in Gitea, which Cloister leaves to people.
CREATE TABLE forge_repo_grants (
  repo text NOT NULL,
  gitea_login text NOT NULL,
  org_user_id text NOT NULL,
  granted boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo, gitea_login)
);
