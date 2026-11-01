-- Device presence: refreshed while a device holds an event stream open (every ping), cleared when its last
-- stream on a replica closes. A device counts as online while seen_at is recent (bot host routing, 4.6).
CREATE TABLE IF NOT EXISTS device_presence (
  device_id text PRIMARY KEY REFERENCES devices(device_id),
  seen_at   timestamptz
);
