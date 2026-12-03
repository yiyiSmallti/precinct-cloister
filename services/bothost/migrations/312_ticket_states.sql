-- ADR 0008: the panel states the engine reports (ticket.changed), projected per user/ticket
-- so services/project can read awaiting_start without waking the engine.
CREATE TABLE bot_ticket_states (
  org_user_id text NOT NULL,
  ticket_id text NOT NULL,
  state text NOT NULL,
  parent text,
  executor text,
  payload jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, ticket_id)
);
