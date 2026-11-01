-- services/bothost. Same database as access, sync and orchestrator; file names are unique across services.

-- How far each task's events (orchestrator task_events) have been pushed to the user's devices as task.event.
CREATE TABLE task_event_push (
  task_id    text PRIMARY KEY,
  pushed_seq integer NOT NULL DEFAULT 0
);
