-- A local task that runs as a project task (spec.project) reports its deliverable through bot_local_task_updates.
-- Those updates, like bot_project_task_updates, are taken as delivered only once the engine has replicated them.
ALTER TABLE bot_local_task_updates ADD COLUMN require_replica boolean NOT NULL DEFAULT false;
