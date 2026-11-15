-- services/bothost: a switch made elsewhere asks the device that runs the bot to hand over first (API 1.6.0, bot.handover).
-- One row per request; the device sets done_at (POST /v1/bot/instances/{id}/handed_over) once its engine pushed and exited.
CREATE TABLE bot_handovers (
  handover_id text PRIMARY KEY,
  org_user_id text NOT NULL,
  instance_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz
);
