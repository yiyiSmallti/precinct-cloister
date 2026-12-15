-- Holds validated, inert proposals from the current member's Index.
CREATE TABLE index_actions (
  id uuid PRIMARY KEY,
  actor text NOT NULL REFERENCES users(org_user_id),
  trigger_id text NOT NULL,
  operation text NOT NULL,
  args jsonb NOT NULL,
  issue_snapshot jsonb,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','executing','applied','failed','unknown')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  finished_at timestamptz,
  UNIQUE (actor,trigger_id,operation)
);
