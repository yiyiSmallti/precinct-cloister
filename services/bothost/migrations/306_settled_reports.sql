-- services/bothost: clicks the engine asked to hear of (daily-tools host interface: a message's settlement "report",
-- delivered to the engine as action.settled). A settled action of such a message is kept until the engine has
-- answered; the runner is asked for when none is attached. A proposed change of the bot's settings waits on this.
ALTER TABLE bot_actions ADD COLUMN report boolean NOT NULL DEFAULT false;
ALTER TABLE bot_actions ADD COLUMN acked  boolean NOT NULL DEFAULT false;
CREATE INDEX bot_actions_report ON bot_actions (org_user_id) WHERE report AND NOT acked;
