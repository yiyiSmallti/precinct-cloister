-- Short-lived 6-digit codes for WeCom smart-bot (long-connection) account binding and sign-in.
-- Works without any public callback domain, ICP filing, 80/443 ports, or trusted IP whitelist.
CREATE TABLE IF NOT EXISTS web_bot_codes (
  code          text PRIMARY KEY,
  kind          text NOT NULL,
  org_user_id   text,
  nonce_hash    text NOT NULL,
  return_to     text NOT NULL DEFAULT '',
  wecom_userid  text,
  status        text NOT NULL DEFAULT 'pending',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  verified_at   timestamptz
);

CREATE INDEX IF NOT EXISTS web_bot_codes_expires ON web_bot_codes (expires_at);
CREATE INDEX IF NOT EXISTS web_bot_codes_nonce ON web_bot_codes (nonce_hash);
