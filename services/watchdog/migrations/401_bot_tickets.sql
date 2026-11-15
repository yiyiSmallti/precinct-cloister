-- services/watchdog: the member bots' tickets, as the bot-workspace change stream (sync's bot_changes) says them
-- (SPEC 3.5: a read-only copy replayed from the stream, never the engine process). Only what the two ticket rules need
-- is kept: one row per open ticket whose latest assignment runs.

-- How far each member's stream has been read.
CREATE TABLE watchdog_bot_cursor (
  org_user_id text PRIMARY KEY,
  last_seq    bigint NOT NULL
);

-- assignment_id and mark (the running assignment's latest report.at, '' before its first report) say which quiet
-- spell this is; quiet_since is when the watchdog saw it begin (its own clock: the engine's may be a device's), or when
-- the bot was last out of reach; turns counts the worker's turns that ended (idleAt moved) since.
CREATE TABLE watchdog_bot_tickets (
  org_user_id   text NOT NULL,
  ticket_id     text NOT NULL,
  assignment_id text NOT NULL,
  mark          text NOT NULL,
  idle_at       text NOT NULL DEFAULT '',
  turns         integer NOT NULL DEFAULT 0,
  watched       boolean NOT NULL,
  quiet_since   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, ticket_id)
);

-- One per quiet spell the watchdog told the member about (whichever rule saw it first): claimed → the bot host is
-- still to be told; done; dropped when, by the time it could be told (the bot host was away), the spell was over.
CREATE TABLE watchdog_ticket_actions (
  org_user_id   text NOT NULL,
  ticket_id     text NOT NULL,
  assignment_id text NOT NULL,
  mark          text NOT NULL,
  rule          text NOT NULL CHECK (rule IN ('silent', 'turns')),
  detail        text NOT NULL,
  state         text NOT NULL CHECK (state IN ('claimed', 'done', 'dropped')),
  attempts      integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, ticket_id, assignment_id, mark)
);
CREATE INDEX watchdog_ticket_actions_open ON watchdog_ticket_actions(state) WHERE state = 'claimed';
