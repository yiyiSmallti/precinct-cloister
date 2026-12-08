-- services/sync: substring search over session_text with pg_trgm (ADR 0013 第 6 节「检索」). Chinese has no word
-- boundaries Postgres' default parser knows, so the search is ILIKE '%…%', which a trigram index can serve.
-- CREATE EXTENSION is not one of the additive changes a release applies on its own: it needs a one-time approval.
-- Where the extension cannot be created here (no privilege, not installed), the migration records a notice and goes
-- on; search then runs the same ILIKE without the index. Once the extension exists, create the index by hand:
--   CREATE INDEX session_text_trgm ON session_text USING gin (text gin_trgm_ops);
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN insufficient_privilege OR undefined_file OR feature_not_supported OR undefined_object THEN
    RAISE NOTICE 'pg_trgm not available (%); session search runs without a trigram index', SQLERRM;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS session_text_trgm ON session_text USING gin (text gin_trgm_ops)';
  END IF;
END
$$;
