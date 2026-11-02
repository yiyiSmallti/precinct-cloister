-- gateway_tokens issued to devices for local org-workspace execution (contracts 1.2.0). Gatehouse presents the
-- token to POST /v1/gateway/resolve; only its hash is stored.
CREATE TABLE IF NOT EXISTS gateway_tokens (
  token_hash   text PRIMARY KEY,
  org_user_id  text NOT NULL,
  device_id    text NOT NULL,
  workspace_id text NOT NULL,
  data_class   text NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gateway_tokens_exp ON gateway_tokens(expires_at);
