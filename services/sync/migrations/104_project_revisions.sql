-- Proposed manifests have their own identifiers. Formal versions keep their existing consecutive numbering.
CREATE TABLE project_revision_proposals (
  proposal_id   text PRIMARY KEY,
  project_id    text NOT NULL,
  workspace_id  text NOT NULL CHECK (workspace_id = project_id),
  issue_id      text NOT NULL,
  task_id       text NOT NULL,
  assignment_id text NOT NULL,
  run           integer NOT NULL CHECK (run > 0),
  round         integer NOT NULL CHECK (round >= 0),
  generation    integer NOT NULL CHECK (generation > 0),
  ticket_id     text NOT NULL,
  org_user_id   text NOT NULL,
  parent        integer NOT NULL CHECK (parent >= 0),
  state         text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'promoted', 'discarded')),
  revision      integer,
  report_seq    integer CHECK (report_seq > 0),
  report_capture_id text,
  entries       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, workspace_id, issue_id, task_id, assignment_id, run, round),
  CHECK ((revision IS NOT NULL) = (state = 'promoted')),
  CHECK ((report_seq IS NULL) = (report_capture_id IS NULL)),
  CHECK (round > 0 OR report_seq IS NULL)
);
CREATE UNIQUE INDEX project_revision_delivery_round ON project_revision_proposals(project_id, workspace_id, issue_id, round) WHERE round > 0;
CREATE UNIQUE INDEX project_revision_report_once ON project_revision_proposals(task_id, report_seq) WHERE report_seq IS NOT NULL;
CREATE TABLE project_revision_closed_issues (
  project_id text NOT NULL,
  workspace_id text NOT NULL,
  issue_id text NOT NULL,
  PRIMARY KEY (project_id, workspace_id, issue_id)
);

-- The caller holds the current issue/delivery locks. This takes the same workspace lock as a normal commit,
-- so validating the head and advancing it are one transaction with the Project state change.
CREATE FUNCTION sync_promote_project_revision(
  p_project text, p_workspace text, p_issue text, p_task text, p_assignment text,
  p_run integer, p_round integer, p_proposal text
) RETURNS TABLE(status text, revision integer, current_revision integer)
LANGUAGE plpgsql AS $$
DECLARE
  v_namespace text := 'project:' || p_project;
  v_proposal project_revision_proposals%ROWTYPE;
  v_head integer;
BEGIN
  PERFORM pg_advisory_xact_lock(727004, hashtext(v_namespace || '|workspace:' || p_workspace));
  SELECT coalesce(max(r.revision), 0) INTO v_head
    FROM revisions r WHERE r.org_user_id = v_namespace AND r.workspace_id = p_workspace;
  SELECT p.* INTO v_proposal FROM project_revision_proposals p
    WHERE p.proposal_id = p_proposal AND p.project_id = p_project AND p.workspace_id = p_workspace
      AND p.issue_id = p_issue AND p.task_id = p_task AND p.assignment_id = p_assignment
      AND p.run = p_run AND p.round = p_round;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_proposal.state = 'promoted' THEN
    RETURN QUERY SELECT 'promoted'::text, v_proposal.revision, v_head;
    RETURN;
  END IF;
  IF p_round = 0 OR v_proposal.state <> 'proposed' OR EXISTS (
    SELECT 1 FROM project_revision_proposals p WHERE p.project_id = p_project AND p.workspace_id = p_workspace
      AND p.issue_id = p_issue AND p.round > p_round
  ) THEN
    RETURN QUERY SELECT 'stale'::text, NULL::integer, v_head;
    RETURN;
  END IF;
  -- The worker may have exited cleanly or been paused after submitting the delivery.
  PERFORM 1 FROM tasks t WHERE t.task_id = p_task AND t.run = p_run AND t.workspace_id = p_workspace
      AND t.org_user_id = v_proposal.org_user_id AND t.base_revision = v_proposal.parent
      AND t.state IN ('running','finished','paused')
      AND t.spec->>'ticket_id' = v_proposal.ticket_id
      AND t.spec->'project' @> jsonb_build_object('project_id', p_project, 'issue_id', p_issue,
        'assignment_id', p_assignment, 'generation', v_proposal.generation, 'kind', 'file')
    FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'stale'::text, NULL::integer, v_head;
    RETURN;
  END IF;
  IF v_proposal.parent <> v_head THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::integer, v_head;
    RETURN;
  END IF;
  INSERT INTO revisions(org_user_id, workspace_id, revision, parent, author, lease_generation, entries)
    VALUES (v_namespace, p_workspace, v_head + 1, v_head, jsonb_build_object('kind', 'task', 'id', p_task), 0, v_proposal.entries);
  UPDATE project_revision_proposals p SET state = 'promoted', revision = v_head + 1 WHERE p.proposal_id = p_proposal;
  RETURN QUERY SELECT 'promoted'::text, v_head + 1, v_head + 1;
END;
$$;

CREATE FUNCTION sync_discard_project_proposals(p_project text, p_workspace text, p_issue text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(727004, hashtext('project:' || p_project || '|workspace:' || p_workspace));
  INSERT INTO project_revision_closed_issues(project_id, workspace_id, issue_id)
    VALUES (p_project, p_workspace, p_issue) ON CONFLICT DO NOTHING;
  UPDATE project_revision_proposals SET state = 'discarded', entries = '[]'::jsonb
    WHERE project_id = p_project AND workspace_id = p_workspace AND issue_id = p_issue AND state = 'proposed';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
