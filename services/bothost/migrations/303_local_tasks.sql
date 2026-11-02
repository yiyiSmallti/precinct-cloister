-- services/bothost: local tasks (architecture "云端 bot 发起的本地任务"; daily-tools host interface v1 task.local).
-- The cloud engine's task.launch becomes a local_task request on the user's devices; one device answers (the user
-- confirms on a card and picks a workspace) and runs the worker; its task.update events come back here and are
-- replayed to the engine until it acknowledges them.

-- state: requested → accepted | declined | expired; accepted → ended (stopped or final). device_id is the device
-- that answered. launch keeps the engine's task.launch params (title, prompt, ticketId, assignmentId).
CREATE TABLE bot_local_tasks (
  org_user_id text NOT NULL,
  task_id     text NOT NULL,
  ticket_id   text NOT NULL,
  launch      jsonb NOT NULL,
  state       text NOT NULL DEFAULT 'requested',
  device_id   text,
  workspace_id text,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  answered_at timestamptz,
  PRIMARY KEY (org_user_id, task_id)
);

-- Worker events (task.update `event`, idempotent by event id), kept until the engine answered task.update.
CREATE TABLE bot_local_task_updates (
  seq         bigserial PRIMARY KEY,
  org_user_id text NOT NULL,
  task_id     text NOT NULL,
  event_id    text NOT NULL,
  event       jsonb NOT NULL,
  acked       boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_user_id, task_id, event_id)
);
CREATE INDEX bot_local_task_updates_unacked ON bot_local_task_updates(org_user_id, seq) WHERE NOT acked;
