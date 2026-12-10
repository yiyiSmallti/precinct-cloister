-- Silent WeCom direct & group chat archive and member interaction profiles.
-- Strictly adheres to _compat.py automatic migration subset (no FK/CHECK/partial index).
CREATE TABLE IF NOT EXISTS bot_wecom_profiles (
  wecom_userid    text PRIMARY KEY,
  org_user_id     text,
  display_name    text NOT NULL DEFAULT '',
  direct_count    integer NOT NULL DEFAULT 0,
  group_count     integer NOT NULL DEFAULT 0,
  last_direct_at  timestamptz,
  last_group_at   timestamptz,
  groups_json     jsonb,
  recent_summary  text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bot_wecom_profiles_org_user ON bot_wecom_profiles (org_user_id);

CREATE TABLE IF NOT EXISTS bot_wecom_archive (
  id              text PRIMARY KEY,
  scope           text NOT NULL,
  chat_id         text NOT NULL DEFAULT '',
  wecom_userid    text NOT NULL,
  org_user_id     text,
  text            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bot_wecom_archive_user_ts ON bot_wecom_archive (wecom_userid, created_at);
CREATE INDEX IF NOT EXISTS bot_wecom_archive_chat_ts ON bot_wecom_archive (chat_id, created_at);
