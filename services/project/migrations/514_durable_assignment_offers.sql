-- Keep a current assignment available while its recipient is offline. The browser form itself
-- is short lived; close and reassignment invalidate an old offer by state and generation.
ALTER TABLE project_assignment_offers ALTER COLUMN expires_at SET DEFAULT 'infinity'::timestamptz;
