CREATE TABLE project_dispatch_receivers (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(org_user_id),
  binding text NOT NULL
);

CREATE TABLE project_assignment_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id text NOT NULL REFERENCES issues(id),
  generation integer NOT NULL,
  assignee text NOT NULL REFERENCES users(org_user_id),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','later','accepted','running','completed','failed','cancelled')),
  mode text CHECK (mode IN ('cloud','external')),
  receiver uuid REFERENCES project_dispatch_receivers(id),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
  claimed_at timestamptz,
  result_summary text,
  UNIQUE(issue_id,generation),
  CHECK ((mode IS NOT DISTINCT FROM 'external') = (receiver IS NOT NULL))
);
CREATE INDEX project_offers_inbox ON project_assignment_offers(assignee,status,expires_at);
CREATE TABLE project_dispatch_receipts (
  offer_id uuid NOT NULL REFERENCES project_assignment_offers(id),
  receiver uuid NOT NULL REFERENCES project_dispatch_receivers(id),
  phase text NOT NULL CHECK (phase IN ('offer','start')),
  PRIMARY KEY (offer_id,receiver,phase)
);

-- Only grandfather work already underway. Fence issued/queued but unstarted legacy
-- commands with a fresh generation even if the host has not yet projected a Ticket.
CREATE TEMP TABLE project_legacy_started (trigger_id text PRIMARY KEY) ON COMMIT DROP;
DO $$
BEGIN
 IF to_regclass('bot_project_tasks') IS NOT NULL THEN
   INSERT INTO project_legacy_started SELECT DISTINCT trigger_id FROM bot_project_tasks WHERE launched;
 END IF;
END $$;
INSERT INTO project_assignment_offers(issue_id,generation,assignee,status,mode)
 SELECT id,generation,assignee,'running','cloud' FROM issues
 WHERE trigger_id IS NOT NULL AND state NOT IN ('closed','completed','proposed')
 AND (state IN ('running','waiting','blocked','review') OR trigger_id IN (SELECT trigger_id FROM project_legacy_started));

CREATE TEMP TABLE project_legacy_pending ON COMMIT DROP AS
 SELECT i.* FROM issues i WHERE i.state IN ('pending','assigned') AND i.trigger_id IS NOT NULL
 AND NOT EXISTS (SELECT FROM project_assignment_offers o WHERE o.issue_id=i.id AND o.generation=i.generation);
INSERT INTO project_outbox(issue_id,payload)
 SELECT id,jsonb_build_object('kind','thread.stop','actor','project','event_id',gen_random_uuid()::text,
  'org_user_id',assignee,'project_id',project_id,'issue_id',id,'generation',generation,
  'expected_trigger_id',trigger_id,'expected_ticket_id',ticket_id,'reason','assignment requires member confirmation')
 FROM project_legacy_pending;
UPDATE issues i SET generation=i.generation+1,state='pending',trigger_id=NULL,ticket_id=NULL,accepted_at=NULL,anomaly=NULL
 FROM project_legacy_pending p WHERE i.id=p.id;
INSERT INTO project_assignment_offers(issue_id,generation,assignee)
 SELECT i.id,i.generation,i.assignee FROM issues i JOIN project_legacy_pending p ON i.id=p.id;
