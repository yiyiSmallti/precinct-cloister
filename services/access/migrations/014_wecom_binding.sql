-- Enterprise WeChat (WeCom) account binding for organization members.
-- One WeCom userid binds to at most one Cloister member (case-insensitive).
ALTER TABLE users ADD COLUMN IF NOT EXISTS wecom_userid text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS wecom_name text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS wecom_bound_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS users_wecom_userid_unique
  ON users (lower(wecom_userid))
  WHERE wecom_userid IS NOT NULL;

-- Short-lived handoff rows for binding a WeCom account to a signed-in web board member.
-- Board creates an intent (bound to browser nonce), access exchanges it for a WeCom OAuth state,
-- then issues a single-use bind ticket back to the board to finish under the member's session.
CREATE TABLE IF NOT EXISTS web_bind_intents (
  intent_hash text PRIMARY KEY,
  org_user_id text NOT NULL REFERENCES users(org_user_id),
  return_to   text NOT NULL,
  nonce_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS web_bind_states (
  state       text PRIMARY KEY,
  org_user_id text NOT NULL REFERENCES users(org_user_id),
  return_to   text NOT NULL,
  nonce_hash  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS web_bind_tickets (
  ticket_hash  text PRIMARY KEY,
  org_user_id  text NOT NULL REFERENCES users(org_user_id),
  wecom_userid text NOT NULL,
  wecom_name   text NOT NULL,
  return_to    text NOT NULL,
  nonce_hash   text NOT NULL,
  expires_at   timestamptz NOT NULL
);
