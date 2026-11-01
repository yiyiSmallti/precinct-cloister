-- services/bothost: cloud daily runner and host-side schedules (daily-tools host interface v1).

-- Which bot host replica holds the user's engine connection, refreshed while it is attached; wake_at throttles
-- starting a runner so replicas woken by the same notification do not all ask the orchestrator.
CREATE TABLE bot_daily_runners (
  org_user_id text PRIMARY KEY,
  runner_id   text,
  attached    boolean NOT NULL DEFAULT false,
  replica     text,
  seen_at     timestamptz NOT NULL DEFAULT now(),
  wake_at     timestamptz
);

-- The host's copy of each schedule the engine keeps (schedule.sync/set/cancel). next_at is the next occurrence
-- to fire, null when none is left; last_at is the last occurrence the host handled.
CREATE TABLE bot_schedules (
  org_user_id text NOT NULL,
  schedule_id text NOT NULL,
  schedule    jsonb NOT NULL,
  next_at     timestamptz,
  last_at     timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, schedule_id)
);
CREATE INDEX bot_schedules_due ON bot_schedules(next_at) WHERE next_at IS NOT NULL;

-- Occurrences already fired (id@at), so a schedule echoed back before the engine heard schedule.fired does not fire
-- twice. acked once the engine answered schedule.fired; unacked ones are replayed after the next host.hello.
CREATE TABLE bot_schedule_fired (
  org_user_id text NOT NULL,
  schedule_id text NOT NULL,
  at          timestamptz NOT NULL,
  fired_at    timestamptz NOT NULL DEFAULT now(),
  acked       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_user_id, schedule_id, at)
);
CREATE INDEX bot_schedule_fired_unacked ON bot_schedule_fired(org_user_id) WHERE NOT acked;
