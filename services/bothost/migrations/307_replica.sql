-- services/bothost: bot workspace replication (Dovetail daily-tools host interface 4.3).

-- Set when the bot comes back to the cloud instance: its engine is started to replay what happened on the device before
-- anything else, and the cloud fires none of the member's schedules until it has (its copy is from before the device).
ALTER TABLE bot_daily_runners ADD COLUMN catch_up boolean NOT NULL DEFAULT false;
