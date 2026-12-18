-- API 1.16.0: a member binds a Gitea account they already have through Gitea OAuth, instead of Cloister making a
-- second account next to it. Additive only, in the automatic compatibility subset of deploy/xjr-cloister/update.

-- How the mapping came about: 'provisioned' (Cloister made the account; password_enc holds its password) or 'oauth'
-- (the member signed in to their own account; refresh_enc holds the OAuth refresh token, sealed with CLOISTER_KEK).
-- NULL on rows from before 1.16.0: provisioned when password_enc is set, otherwise unknown (bound again by OAuth).
ALTER TABLE forge_member_mappings ADD COLUMN kind text;
ALTER TABLE forge_member_mappings ADD COLUMN refresh_enc text;

-- 'name_taken': Gitea already has an account by the member's name (or its e-mail), so Cloister stops and lets the
-- member choose between binding that account (if it is theirs) and a new account with a suffixed name; NULL pending.
ALTER TABLE forge_provision_jobs ADD COLUMN state text;
-- The member asked for a new account although the name is taken: make it with a suffixed name. NULL is false.
ALTER TABLE forge_provision_jobs ADD COLUMN allow_suffix boolean;

-- One OAuth round trip of a member binding their Gitea account: started from one of their approved devices, back
-- from Gitea with the account it names (gitea_uid onwards), and bound once the person in the browser confirms it.
CREATE TABLE forge_bind_states (
  state_hash   text PRIMARY KEY,
  org_user_id  text NOT NULL,
  device_id    text NOT NULL,
  verifier_enc text NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  confirm_hash text,
  gitea_uid    text,
  gitea_login  text,
  refresh_enc  text
);
