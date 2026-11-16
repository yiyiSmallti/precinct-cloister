-- services/bothost: a local task the user chose to run in the cloud (API 1.7.0, local_task_answer.cloud_task_id).
-- The device that answered dispatched a cloud task for the engine's Ticket; that task's events are relayed to the
-- engine as task.update (bot_local_task_updates, event id "<cloud task>:<seq>") in place of a local worker's.
ALTER TABLE bot_local_tasks ADD COLUMN cloud_task_id text;
CREATE UNIQUE INDEX bot_local_tasks_cloud ON bot_local_tasks(cloud_task_id) WHERE cloud_task_id IS NOT NULL;
