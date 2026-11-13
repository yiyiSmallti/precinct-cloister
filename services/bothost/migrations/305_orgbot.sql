-- services/bothost: the org bot (SPEC 3.3 总 bot; architecture 5.5): the Router instance on organization-level
-- Sources (WeCom group chats), fixed to observe.

-- Decisions the org bot's engine reported (daily-tools host capability `decisions`). In observe mode a positive
-- assessment is an ignore marked would_accept; the console lists them, nothing acts on them.
CREATE TABLE org_bot_decisions (
  decision_id  text PRIMARY KEY,
  trigger_id   text NOT NULL,
  kind         text NOT NULL,
  would_accept boolean NOT NULL DEFAULT false,
  reason       text,
  decision     jsonb NOT NULL,
  at           timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_bot_decisions_at ON org_bot_decisions(at DESC);
