-- Web sign-in for the project board (services/project serves /board). WeCom sign-in in a browser ends at access,
-- which hands the board a single-use ticket; the board's own origin trades it for a session cookie, so the cookie
-- never has to cross hosts. The board starts each sign-in with a nonce in a cookie of its own and hands access only
-- its SHA-256 (nonce_hash); the ticket is good only in the browser holding that cookie, so a ticket link sent to
-- someone else signs no one in. Only SHA-256 of nonces, tickets and session tokens are stored.
CREATE TABLE web_login_states (
  state      text PRIMARY KEY,
  return_to  text NOT NULL,
  nonce_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE web_tickets (
  ticket_hash text PRIMARY KEY,
  org_user_id text NOT NULL,
  return_to   text NOT NULL,
  nonce_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL
);
CREATE TABLE web_sessions (
  session_hash text PRIMARY KEY,
  org_user_id  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX web_sessions_user ON web_sessions(org_user_id);
