-- VastrRam database size diagnostics (READ ONLY).
-- Run in Supabase SQL Editor. These queries do not update or delete records.

-- 1) Overall database and primary VastrRam table footprint.
select
  current_database() as database_name,
  pg_size_pretty(pg_database_size(current_database())) as database_size,
  pg_size_pretty(pg_relation_size('public.vastrram_documents')) as table_heap_size,
  pg_size_pretty(pg_indexes_size('public.vastrram_documents')) as indexes_size,
  pg_size_pretty(pg_total_relation_size('public.vastrram_documents')) as total_table_size;

-- 2) Approximate JSON payload size and document count by logical collection.
select
  collection_path,
  count(*) as document_count,
  pg_size_pretty(sum(pg_column_size(data))::bigint) as estimated_json_payload_size,
  round(avg(pg_column_size(data)))::bigint as average_payload_bytes,
  max(pg_column_size(data)) as largest_payload_bytes
from public.vastrram_documents
group by collection_path
order by sum(pg_column_size(data)) desc;

-- 3) Largest individual documents. Inspect these before considering any cleanup.
select
  path,
  pg_size_pretty(pg_column_size(data)::bigint) as json_payload_size,
  pg_column_size(data) as payload_bytes,
  updated_at
from public.vastrram_documents
order by pg_column_size(data) desc
limit 50;

-- 4) Index sizes: useful for checking whether indexes dominate storage.
select
  indexrelid::regclass as index_name,
  pg_size_pretty(pg_relation_size(indexrelid)) as index_size
from pg_stat_user_indexes
where schemaname = 'public'
  and relname = 'vastrram_documents'
order by pg_relation_size(indexrelid) desc;
