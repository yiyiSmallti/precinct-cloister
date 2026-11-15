-- services/sync: the conversation log of a member's bot (its main dsh Session), which follows the bot between the cloud and
-- the member's devices like the change stream. One row per event, at its position in the log (seq, from 0); the event is
-- kept as the JSON text it came as. Written only at the end, by the bot lease's holder.
CREATE TABLE bot_log (
  org_user_id text NOT NULL,
  seq         bigint NOT NULL,
  event       text NOT NULL,
  PRIMARY KEY (org_user_id, seq)
);
