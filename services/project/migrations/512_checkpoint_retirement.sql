-- Keep superseded reservations in the Issue's round history; workers poll only live ones.
ALTER TABLE project_checkpoints ADD COLUMN retired boolean NOT NULL DEFAULT false;
