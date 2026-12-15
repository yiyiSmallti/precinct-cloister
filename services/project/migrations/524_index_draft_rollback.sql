-- During rollback, the old confirmation path attempts to replace the creator.
-- Keep Index-origin proposals bound to the original human at the database boundary.
ALTER TABLE issues ADD COLUMN index_origin boolean NOT NULL DEFAULT false
  CONSTRAINT issues_index_origin_creator CHECK (
    NOT index_origin OR proposed_by IS NOT DISTINCT FROM ('bot:' || creator)
  );
