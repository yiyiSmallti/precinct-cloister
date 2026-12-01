-- Fence incoming commands per Issue and keep their responses stable across bothost replicas.
CREATE TABLE bot_project_dispatches (
  project_id text NOT NULL,
  issue_id text NOT NULL,
  generation integer NOT NULL,
  org_user_id text NOT NULL,
  trigger_id text NOT NULL UNIQUE,
  after_seq bigint NOT NULL,
  ticket_id text,
  terminal_event_id text,
  assignment jsonb NOT NULL,
  PRIMARY KEY (project_id, issue_id, generation)
);
CREATE TABLE bot_project_events (
  event_id text PRIMARY KEY,
  command jsonb NOT NULL,
  response jsonb NOT NULL
);

-- Lifecycle requests share the bot's ordered delivery queue with source.deliver.
ALTER TABLE bot_triggers ADD COLUMN project_control jsonb;
CREATE UNIQUE INDEX bot_project_controls_event ON bot_triggers((project_control->>'event_id')) WHERE project_control IS NOT NULL;

-- Assignments on either bot instance point to real cloud tasks and their durable event stream.
CREATE TABLE bot_project_tasks (
  org_user_id text NOT NULL,
  assignment_id text NOT NULL,
  ticket_id text NOT NULL,
  trigger_id text NOT NULL REFERENCES bot_project_dispatches(trigger_id),
  task_id text NOT NULL UNIQUE,
  spec jsonb NOT NULL,
  cancel_requested boolean NOT NULL DEFAULT false,
  cancelled boolean NOT NULL DEFAULT false,
  cancel_retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  launched boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_user_id, assignment_id)
);
CREATE INDEX bot_project_tasks_trigger ON bot_project_tasks(trigger_id);
CREATE INDEX bot_project_tasks_cancel_pending ON bot_project_tasks(cancel_retry_at) WHERE cancel_requested AND NOT cancelled;

CREATE TABLE bot_project_task_updates (
  seq bigserial PRIMARY KEY,
  org_user_id text NOT NULL,
  task_id text NOT NULL REFERENCES bot_project_tasks(task_id),
  event_id text NOT NULL,
  event jsonb NOT NULL,
  acked boolean NOT NULL DEFAULT false,
  UNIQUE (task_id, event_id)
);
CREATE INDEX bot_project_task_updates_unacked ON bot_project_task_updates(org_user_id, seq) WHERE NOT acked;

-- A cloud cancellation can finish a Ticket whose close deferred while the Worker was still busy.
-- Forward that single terminal report after the engine has recorded the close outcome.
CREATE VIEW bot_project_task_updates_pending AS
SELECT u.*, t.assignment_id, t.ticket_id
FROM bot_project_task_updates u
JOIN bot_project_tasks t USING (task_id)
JOIN bot_project_dispatches d ON d.trigger_id = t.trigger_id
WHERE NOT u.acked AND (
  NOT t.cancel_requested OR (
    u.event->>'state' = 'dropped' AND EXISTS (
      SELECT 1 FROM bot_triggers b
      WHERE b.project_control IS NOT NULL AND b.project_control->>'event_id' = d.terminal_event_id
        AND b.project_control->>'method' = 'thread.closed' AND b.done
    )
  )
);
