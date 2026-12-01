-- A project stop can be acknowledged independently of an in-progress ordinary bot turn.
ALTER TABLE bot_turns ADD COLUMN project_stop boolean NOT NULL DEFAULT false;
DROP INDEX bot_turns_one_open;
CREATE UNIQUE INDEX bot_turns_one_open ON bot_turns(org_user_id, project_stop) WHERE state = 'open';
