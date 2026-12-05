-- Project tasks that a member's device dispatched (POST /v1/tasks with issue_id). They have no worker launch of their
-- own, but the Issue's lifecycle still ends them: thread.stop and thread.closed of their dispatch mark them, and the
-- cancel sweep also marks those whose Issue moved on (another assignee or generation, settled, member gone).
CREATE TABLE bot_device_project_tasks (
  task_id text PRIMARY KEY,
  org_user_id text NOT NULL,
  trigger_id text NOT NULL REFERENCES bot_project_dispatches(trigger_id),
  project_id text NOT NULL,
  issue_id text NOT NULL,
  generation integer NOT NULL,
  ticket_id text NOT NULL,
  assignment_id text NOT NULL,
  launched boolean NOT NULL DEFAULT false,
  cancel_requested boolean NOT NULL DEFAULT false,
  cancelled boolean NOT NULL DEFAULT false,
  cancel_retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_device_project_tasks_trigger ON bot_device_project_tasks(trigger_id);
CREATE INDEX bot_device_project_tasks_cancel_pending ON bot_device_project_tasks(cancel_retry_at) WHERE cancel_requested AND NOT cancelled;
CREATE INDEX bot_device_project_tasks_live ON bot_device_project_tasks(issue_id) WHERE NOT cancel_requested;
