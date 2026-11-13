-- services/bothost: WeCom channel (SPEC 3.3 wecom Source, architecture 5.6).

-- Messages on their way to WeCom, queued in the transaction that stored the outbox message and sent in order per
-- user. proactive marks pushes of client-channel messages, which obey the policy's push switch and hours when sent;
-- held is set while such a push waits for the push hours (it then does not block the user's later messages).
CREATE TABLE bot_wecom_out (
  seq         bigserial PRIMARY KEY,
  org_user_id text NOT NULL,
  touser      text NOT NULL,
  message_id  text NOT NULL,
  message     jsonb NOT NULL,
  proactive   boolean NOT NULL DEFAULT false,
  held        boolean NOT NULL DEFAULT false,
-- `sending`: taken by a sender and on its way to WeCom. It is committed before the send call, together with the
-- message's prompt below, so a member who answers before WeCom has answered us is understood; a sender that stops
-- mid-flight leaves the row behind, and another one puts it back in the queue after claimed_at ages out.
  state       text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'dropped')),
  attempts    integer NOT NULL DEFAULT 0,
  not_before  timestamptz NOT NULL DEFAULT now(),
  claimed_at  timestamptz,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  UNIQUE (org_user_id, message_id)
);
CREATE INDEX bot_wecom_out_open ON bot_wecom_out(seq) WHERE state IN ('pending', 'sending');

-- A sent message whose actions the user can settle from the chat: a button card (task_id, response_code to update
-- it) or a numbered text. options is [{n, action_id, kind, label}].
CREATE TABLE bot_wecom_prompts (
  org_user_id   text NOT NULL,
  message_id    text NOT NULL,
  task_id       text NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('card', 'text')),
  options       jsonb NOT NULL,
  response_code text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  settled_at    timestamptz,
  PRIMARY KEY (org_user_id, message_id)
);
CREATE INDEX bot_wecom_prompts_task ON bot_wecom_prompts(org_user_id, task_id);

-- Which prompt and option a number sent on WeCom answered, by the inbound MsgId: WeCom repeats a callback it got no
-- answer to in time, and the repeat must mean the same answer, never the next open prompt.
CREATE TABLE bot_wecom_answers (
  org_user_id text NOT NULL,
  msg_id      text NOT NULL,
  message_id  text NOT NULL,
  action_id   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_user_id, msg_id)
);
