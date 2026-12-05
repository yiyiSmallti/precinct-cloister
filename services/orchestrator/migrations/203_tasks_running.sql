-- services/orchestrator: the running tasks, which the watchdog looks at on every tick (and the orchestrator on start),
-- without reading every task ever run.
CREATE INDEX tasks_running ON tasks(task_id) WHERE state = 'running';
