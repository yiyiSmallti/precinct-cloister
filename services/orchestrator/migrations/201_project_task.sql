ALTER TABLE tasks ADD COLUMN project_archive jsonb;
ALTER TABLE tasks ADD COLUMN project_rebase_from integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX tasks_project_assignment ON tasks (
  org_user_id, (spec->'project'->>'project_id'), (spec->'project'->>'issue_id'),
  (spec->'project'->>'generation'), (spec->'project'->>'assignment_id')
) WHERE spec ? 'project';

CREATE TABLE project_task_inputs (
  task_id text NOT NULL REFERENCES tasks(task_id),
  input_id text NOT NULL,
  digest text NOT NULL,
  PRIMARY KEY (task_id, input_id)
);

CREATE TABLE project_task_report_captures (
  task_id text NOT NULL,
  seq integer NOT NULL,
  run integer NOT NULL,
  capture_id text NOT NULL UNIQUE,
  entries jsonb NOT NULL,
  PRIMARY KEY (task_id, seq),
  FOREIGN KEY (task_id, seq) REFERENCES task_events(task_id, seq)
);
