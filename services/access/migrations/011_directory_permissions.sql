-- ADR 0008: directory permissions granted by admins (knowledge.review first).
ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions jsonb NOT NULL DEFAULT '[]';
