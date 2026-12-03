-- Ordinary board sessions omit both fields. Browser enrollment pins its
-- approved device even when sign-in did not originate from an MCP attempt.
ALTER TABLE web_sessions
  ADD COLUMN enrollment_attempt text,
  ADD COLUMN enrollment_device_id text REFERENCES devices(device_id);
