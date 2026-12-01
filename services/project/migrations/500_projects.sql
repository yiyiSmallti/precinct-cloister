CREATE TABLE projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  owner_id text NOT NULL REFERENCES users(org_user_id),
  auto_merge boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_members (
  project_id text NOT NULL REFERENCES projects(id),
  user_id text NOT NULL REFERENCES users(org_user_id),
  role text NOT NULL CHECK (role IN ('owner','member')),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members(user_id);

CREATE TABLE issues (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id),
  creator text NOT NULL,
  assignee text NOT NULL REFERENCES users(org_user_id),
  title text NOT NULL,
  body text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file','code','answer')),
  review boolean NOT NULL,
  repo text,
  state text NOT NULL CHECK (state IN ('proposed','pending','assigned','running','waiting','blocked','review','completed','closed')),
  generation integer NOT NULL DEFAULT 1,
  ticket_id text,
  trigger_id text UNIQUE,
  accepted_at timestamptz,
  anomaly text,
  decision_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'code' OR (review AND repo IS NOT NULL))
);
CREATE INDEX issues_board ON issues(project_id,state);
CREATE UNIQUE INDEX issues_active_ticket ON issues(assignee,ticket_id) WHERE ticket_id IS NOT NULL;

CREATE TABLE deliveries (
  id text PRIMARY KEY,
  issue_id text NOT NULL REFERENCES issues(id),
  generation integer NOT NULL,
  round integer NOT NULL,
  kind text NOT NULL,
  reference jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('open','changes_requested','approved','merged','closed')),
  ci text,
  report_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issue_id,round),
  UNIQUE (issue_id,generation,report_key)
);
CREATE TABLE issue_events (
  id bigserial PRIMARY KEY,
  issue_id text NOT NULL REFERENCES issues(id),
  generation integer NOT NULL,
  event text NOT NULL,
  actor text NOT NULL,
  state text NOT NULL,
  detail jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_events_issue ON issue_events(issue_id,id);

-- Persist the engine message before acknowledging the user's transaction. Per-Issue order
-- matters even across generations when the same member is assigned again.
CREATE TABLE project_outbox (
  seq bigserial PRIMARY KEY,
  issue_id text NOT NULL REFERENCES issues(id),
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT now(),
  last_error text,
  sent_at timestamptz
);
CREATE INDEX project_outbox_unsent ON project_outbox(issue_id,seq) WHERE sent_at IS NULL;

CREATE TABLE project_bot_cursor (
  org_user_id text PRIMARY KEY REFERENCES bot_change_heads(org_user_id) ON DELETE CASCADE,
  last_seq bigint NOT NULL
);
CREATE TABLE project_report_marks (
  issue_id text NOT NULL REFERENCES issues(id), generation integer NOT NULL, report_key text NOT NULL,
  PRIMARY KEY(issue_id,generation,report_key)
);

CREATE TABLE project_checkpoints (
  issue_id text NOT NULL REFERENCES issues(id), generation integer NOT NULL, round integer NOT NULL,
  assignment_id text NOT NULL, report_key text NOT NULL, paths jsonb NOT NULL,
  task_id text, run integer, source_event_id text, last_error text,
  due timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(issue_id,generation,round)
);
