-- Customer communication records forwarded or noted by members via WeCom smart bot.
-- Keeps _compat.py compatibility (no REFERENCES, no CHECK, simple DEFAULT strings).
CREATE TABLE IF NOT EXISTS bot_customer_records (
  id text PRIMARY KEY,
  customer_name text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'direct',
  reporter_wecom_userid text NOT NULL,
  reporter_org_user_id text,
  title text NOT NULL DEFAULT '',
  raw_text text NOT NULL,
  summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bot_customer_records_customer_idx ON bot_customer_records(customer_name);
CREATE INDEX IF NOT EXISTS bot_customer_records_created_idx ON bot_customer_records(created_at);
