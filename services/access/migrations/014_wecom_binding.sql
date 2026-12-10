-- Enterprise WeChat (WeCom) account binding for organization members.
ALTER TABLE users ADD COLUMN wecom_userid text;
ALTER TABLE users ADD COLUMN wecom_name text;
ALTER TABLE users ADD COLUMN wecom_bound_at timestamptz;

CREATE INDEX IF NOT EXISTS users_wecom_userid_idx ON users (wecom_userid);

-- Short-lived handoff rows for binding a WeCom account to a signed-in web board member.
CREATE TABLE IF NOT EXISTS web_bind_intents (
  intent_hash text PRIMARY KEY,
  org_user_id text NOT NULL,
  return_to   text NOT NULL,
  nonce_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS web_bind_states (
  state       text PRIMARY KEY,
  org_user_id text NOT NULL,
  return_to   text NOT NULL,
  nonce_hash  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS web_bind_tickets (
  ticket_hash  text PRIMARY KEY,
  org_user_id  text NOT NULL,
  wecom_userid text NOT NULL,
  wecom_name   text NOT NULL,
  return_to    text NOT NULL,
  nonce_hash   text NOT NULL,
  expires_at   timestamptz NOT NULL
);
