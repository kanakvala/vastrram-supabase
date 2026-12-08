-- VastrRam Supabase Realtime publication repair (safe to run more than once).
-- VastrRam stores all logical collections in public.vastrram_documents.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    RAISE EXCEPTION 'Publication supabase_realtime does not exist in this Supabase project.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'vastrram_documents'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.vastrram_documents';
  END IF;
END
$$;

-- FULL replica identity is needed so DELETE events contain the old row path.
ALTER TABLE public.vastrram_documents REPLICA IDENTITY FULL;

-- Expected: exactly one row for public.vastrram_documents.
SELECT pubname, schemaname, tablename
FROM pg_publication_tables
WHERE pubname = 'supabase_realtime'
  AND schemaname = 'public'
  AND tablename = 'vastrram_documents';
