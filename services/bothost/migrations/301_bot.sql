-- services/bothost: daily bot instances, Source triggers, turns and outbox (SPEC 3.3, architecture 4.6).

-- Host instances of a user's daily bot. Exactly one active per user; the cloud instance exists from first use.
CREATE TABLE bot_instances (
  instance_id      text PRIMARY KEY,
  org_user_id      text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('cloud', 'device')),
  device_id        text,
  display_name     text,
  state            text NOT NULL CHECK (state IN ('active', 'standby', 'unreachable')),
  last_seen        timestamptz NOT NULL DEFAULT now(),
  lease_generation integer,
  -- When the user was last told their active device is offline (once per offline spell).
  offline_noticed_at timestamptz,
  UNIQUE (org_user_id, device_id)
);
CREATE UNIQUE INDEX bot_instances_one_active ON bot_instances(org_user_id) WHERE state = 'active';

-- The bot-workspace lease token while the cloud instance holds it (the device holds its own).
CREATE TABLE bot_cloud_leases (
  org_user_id text PRIMARY KEY,
  lease_token text NOT NULL,
  generation  integer NOT NULL
);

-- Every Trigger a Source produced, once (id is the idempotency key). turn_id is set when it goes out in a turn;
-- done when that turn's outbox came back. Pending triggers of a user are delivered in arrival order.
CREATE TABLE bot_triggers (
  org_user_id text NOT NULL,
  trigger_id  text NOT NULL,
  trigger     jsonb NOT NULL,
  seq         bigserial,
  turn_id     text,
  done        boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, trigger_id)
);
CREATE INDEX bot_triggers_pending ON bot_triggers(org_user_id, seq) WHERE NOT done;

-- One open turn per user at a time (per-user serial delivery).
CREATE TABLE bot_turns (
  turn_id     text PRIMARY KEY,
  org_user_id text NOT NULL,
  instance_id text NOT NULL,
  state       text NOT NULL CHECK (state IN ('open', 'done', 'cancelled')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz
);
CREATE UNIQUE INDEX bot_turns_one_open ON bot_turns(org_user_id) WHERE state = 'open';

CREATE TABLE bot_outbox (
  org_user_id text NOT NULL,
  message_id  text NOT NULL,
  message     jsonb NOT NULL,
  turn_id     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, message_id)
);

-- Settled quick actions (confirm / reject / later); a message's action is settled once.
CREATE TABLE bot_actions (
  org_user_id text NOT NULL,
  message_id  text NOT NULL,
  action_id   text NOT NULL,
  kind        text NOT NULL,
  settled_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, message_id)
);
