-- services/watchdog (SPEC 3.5).

-- One row per task run the watchdog acted on: the claim that keeps replicas (and later ticks) from acting twice.
-- claimed → the pause is still to be made; paused → the owner's bot host is still to be told; done; skipped → the
-- run had ended by itself before the pause.
CREATE TABLE watchdog_actions (
  task_id     text NOT NULL,
  run         integer NOT NULL,
  org_user_id text NOT NULL,
  rule        text NOT NULL CHECK (rule IN ('repeat', 'stall')),
  detail      text NOT NULL,
  state       text NOT NULL CHECK (state IN ('claimed', 'paused', 'done', 'skipped')),
  snapshot_id text,
  attempts    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, run)
);
CREATE INDEX watchdog_actions_open ON watchdog_actions(state) WHERE state IN ('claimed', 'paused');

-- Latest health probe of each target, for the console's health panel. The watchdog's own row is its heartbeat.
CREATE TABLE watchdog_health (
  target     text PRIMARY KEY,
  ok         boolean NOT NULL,
  detail     text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now()
);
