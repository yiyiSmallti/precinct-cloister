-- Epoch zero preserves idempotency keys for the current head of a pre-upgrade PR.
ALTER TABLE gitea_pulls ADD COLUMN head_epoch integer NOT NULL DEFAULT 0;

-- A running pre-upgrade Worker already knows the original branch, even if it has
-- not opened a PR. Only subsequent assignments should use a generation suffix.
INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch)
SELECT i.id,i.generation,i.ticket_id,i.project_id,i.repo,'issue-'||i.id
  FROM issues i JOIN project_repos r USING(project_id,repo)
 WHERE i.kind='code' AND i.generation>1 AND i.ticket_id IS NOT NULL
   AND i.state NOT IN ('completed','closed')
ON CONFLICT(issue_id,generation) DO NOTHING;

-- The old cleanup job may have been queued just before deployment. A reserved
-- legacy ref now belongs to its newest in-flight generation, even at the same SHA.
UPDATE gitea_pulls p SET cleanup_pending=false WHERE cleanup_pending AND EXISTS (
  SELECT FROM gitea_pulls newer WHERE newer.issue_id=p.issue_id AND newer.generation>p.generation
    AND newer.project_id=p.project_id AND newer.repo=p.repo AND newer.branch=p.branch
);

-- An old A -> B -> A projection could acknowledge the merge while leaving B
-- as the latest delivery. Re-read upstream on the next reconciliation.
UPDATE gitea_pulls p SET sha=NULL,ci=NULL,approval_key=NULL,terminal=NULL
 FROM issues i
 WHERE i.id=p.issue_id AND i.generation=p.generation AND i.ticket_id=p.ticket_id
   AND i.state NOT IN ('completed','closed') AND p.sha IS NOT NULL
   AND p.sha IS DISTINCT FROM (
     SELECT d.reference->>'sha' FROM deliveries d
      WHERE d.issue_id=p.issue_id AND d.generation=p.generation ORDER BY d.round DESC LIMIT 1
   );
