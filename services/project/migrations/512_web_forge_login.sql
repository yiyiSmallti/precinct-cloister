CREATE TABLE project_web_forge_logins (
  state_hash text PRIMARY KEY,
  nonce_hash text NOT NULL,
  return_to text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX project_web_forge_logins_expiry ON project_web_forge_logins(expires_at);
