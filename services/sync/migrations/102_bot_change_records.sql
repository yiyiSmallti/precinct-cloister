-- services/sync: a record's latest version in the bot change stream, handed back with a conflict so the stale writer can
-- put its copy back to it.
CREATE INDEX bot_changes_record ON bot_changes (org_user_id, (change->>'table'), (change->'pk'), seq DESC);
