-- ADR 0008: promote file proposals a device submitted for its project Issue (no cloud task row).
CREATE OR REPLACE FUNCTION sync_promote_project_revision(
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
  -- ADR 0008 决定 5: a device proposal (task device:<ticket>) has no cloud task. services/project wrote it
  -- for the assignee of the current generation and holds the Issue lock; the proposal row is the proof.
  IF v_proposal.task_id = 'device:' || v_proposal.ticket_id THEN
    PERFORM 1;
  ELSE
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
