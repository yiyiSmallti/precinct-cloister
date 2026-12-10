-- Dynamic Gitea UID <-> Cloister member mappings for WeCom auto-provisioned members,
-- plus short-lived single-use provision tickets handed from access to project.
CREATE TABLE IF NOT EXISTS forge_member_mappings (
  forge_uid   text PRIMARY KEY,
  org_user_id text NOT NULL UNIQUE REFERENCES users(org_user_id),
  gitea_login text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS web_provision_tickets (
  ticket_hash      text PRIMARY KEY,
  wecom_userid     text NOT NULL,
  wecom_name       text NOT NULL,
  wecom_department text NOT NULL DEFAULT '',
  wecom_email      text NOT NULL DEFAULT '',
  return_to        text NOT NULL,
  nonce_hash       text NOT NULL,
  expires_at       timestamptz NOT NULL
);
