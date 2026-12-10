-- Organization permission hierarchy: roles, managed departments, and department tree.
-- Keeps _compat.py compatibility (no REFERENCES, no CHECK, simple DEFAULT values).
ALTER TABLE users ADD COLUMN IF NOT EXISTS org_role text NOT NULL DEFAULT 'member';
ALTER TABLE users ADD COLUMN IF NOT EXISTS managed_departments jsonb NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS departments (
  dept_id     text PRIMARY KEY,
  parent_id   text NOT NULL DEFAULT '',
  name        text NOT NULL DEFAULT '',
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS departments_parent_idx ON departments(parent_id);
CREATE INDEX IF NOT EXISTS users_org_role_idx ON users(org_role);
CREATE INDEX IF NOT EXISTS users_department_idx ON users(department);
