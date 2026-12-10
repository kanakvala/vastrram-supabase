-- VastrRam v344 — query-guard performance optimization for the already-installed Phase 1 schema.
-- Safe for the user's current project: does not recreate tables, drop policies, truncate rows,
-- alter imported documents, or replace the existing two-argument commit RPC.
--
-- Prerequisites already established in this project:
--   private.vastrram_config + private.vastrram_is_admin()
--   private.vastrram_valid_document_path(text)
--   private.vastrram_deep_merge(jsonb,jsonb)
--   private.vastrram_resolve_special_values(jsonb)
--   public.vastrram_documents with RLS enabled
--   public.vastrram_public_read_document(text)
--   public.vastrram_public_list_invoices(text)
--
-- This replaces the three-argument RPC with an equivalent guarded implementation that uses JSONB containment to narrow matching rows before validation.
-- The existing two-argument overload remains untouched for rollback compatibility. No rows are deleted or rewritten.

begin;

do $preflight$
begin
  if to_regclass('public.vastrram_documents') is null then
    raise exception 'VastrRam Phase 1 table public.vastrram_documents is missing. Do not run this migration on a different schema.';
  end if;
  if to_regclass('private.vastrram_config') is null
     or to_regprocedure('private.vastrram_is_admin()') is null
     or to_regprocedure('private.vastrram_valid_document_path(text)') is null
     or to_regprocedure('private.vastrram_deep_merge(jsonb,jsonb)') is null
     or to_regprocedure('private.vastrram_resolve_special_values(jsonb)') is null then
    raise exception 'VastrRam Phase 1 private functions/configuration are missing. Stop and reconcile the database schema first.';
  end if;
  if not exists (
    select 1
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = 'vastrram_documents'
      and c.relrowsecurity
  ) then
    raise exception 'RLS is not enabled on public.vastrram_documents.';
  end if;
  if not exists (
    select 1 from private.vastrram_config
    where singleton = true and admin_user_id is not null
  ) then
    raise exception 'VastrRam admin UUID is not configured. Configure private.vastrram_config before applying this migration.';
  end if;
end;
$preflight$;

create or replace function public.vastrram_commit_documents(
  p_ops jsonb,
  p_read_versions jsonb default '[]'::jsonb,
  p_query_guards jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  op jsonb;
  item jsonb;
  guard jsonb;
  filter_item jsonb;
  candidate record;
  current_paths text[] := array[]::text[];
  expected_paths text[] := array[]::text[];
  collection_name text;
  field_name text;
  op_name text;
  op_type text;
  doc_path text;
  doc_data jsonb;
  current_data jsonb;
  expected_version bigint;
  current_version bigint;
  stamp timestamptz := pg_catalog.clock_timestamp();
  matched boolean;
  actual_value jsonb;
  filter_value jsonb;
  fast_filters jsonb := '{}'::jsonb;
  v_exists boolean;
  v_changed integer := 0;
  v_deleted integer := 0;
begin
  -- Browser requests must carry the configured admin's authenticated JWT.
  -- Netlify server functions may use the private service-role credential.
  if not (private.vastrram_is_admin() or coalesce(auth.role(), '') = 'service_role') then
    raise exception using errcode = '42501', message = 'VastrRam administrator access is required.';
  end if;

  if pg_catalog.jsonb_typeof(coalesce(p_ops, '[]'::jsonb)) <> 'array'
     or pg_catalog.jsonb_typeof(coalesce(p_read_versions, '[]'::jsonb)) <> 'array'
     or pg_catalog.jsonb_typeof(coalesce(p_query_guards, '[]'::jsonb)) <> 'array' then
    raise exception 'Invalid VastrRam write payload.';
  end if;
  if pg_catalog.jsonb_array_length(coalesce(p_ops, '[]'::jsonb)) > 500 then
    raise exception 'A VastrRam write batch cannot exceed 500 document operations.';
  end if;

  -- Lock affected collections in deterministic order. This serializes writes with
  -- transactions that read any query in the same collection.
  for collection_name in
    select distinct x.collection_name
    from (
      select pg_catalog.regexp_replace(coalesce(value ->> 'path', ''), '/[^/]+$', '') as collection_name
      from pg_catalog.jsonb_array_elements(coalesce(p_ops, '[]'::jsonb))
      union all
      select value ->> 'collection_path' as collection_name
      from pg_catalog.jsonb_array_elements(coalesce(p_query_guards, '[]'::jsonb))
      union all
      select pg_catalog.regexp_replace(coalesce(value ->> 'path', ''), '/[^/]+$', '') as collection_name
      from pg_catalog.jsonb_array_elements(coalesce(p_read_versions, '[]'::jsonb))
    ) x
    where x.collection_name is not null and x.collection_name <> ''
    order by x.collection_name
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(collection_name, 0));
  end loop;

  -- Validate point reads, including paths that did not exist when read.
  for item in select value from pg_catalog.jsonb_array_elements(coalesce(p_read_versions, '[]'::jsonb))
  loop
    doc_path := coalesce(item ->> 'path', '');
    if not private.vastrram_valid_document_path(doc_path) then
      raise exception 'Invalid VastrRam read-version path: %', doc_path;
    end if;
    expected_version := coalesce(nullif(item ->> 'version', '')::bigint, 0);
    select d.version into current_version
    from public.vastrram_documents d
    where d.path = doc_path
    for update;
    v_exists := found;

    if expected_version = 0 then
      if v_exists then
        raise exception using errcode = '40001', message = 'A record changed while this action was being processed. Refresh and retry.';
      end if;
    elsif not v_exists or current_version <> expected_version then
      raise exception using errcode = '40001', message = 'A record changed in another session. Reopen it and retry.';
    end if;
  end loop;

  -- Validate query reads. This application uses unbounded equality/IN queries
  -- inside its financial transactions; the guard verifies membership and versions.
  for guard in select value from pg_catalog.jsonb_array_elements(coalesce(p_query_guards, '[]'::jsonb))
  loop
    collection_name := coalesce(guard ->> 'collection_path', '');
    if collection_name = '' or pg_catalog.jsonb_typeof(coalesce(guard -> 'filters', '[]'::jsonb)) <> 'array'
       or pg_catalog.jsonb_typeof(coalesce(guard -> 'docs', '[]'::jsonb)) <> 'array' then
      raise exception 'Invalid VastrRam transaction query guard.';
    end if;

    current_paths := array[]::text[];
    expected_paths := array[]::text[];

    -- Build a conservative JSONB containment pre-filter from simple equality
    -- predicates. The Phase 1 jsonb_path_ops GIN index can use this condition,
    -- avoiding a full scan of a large payments/ledger collection for common
    -- customerId/paymentId/orderId lookups. The loop below still re-evaluates
    -- every original predicate, preserving the exact transaction-guard rules.
    fast_filters := '{}'::jsonb;
    for filter_item in select value from pg_catalog.jsonb_array_elements(coalesce(guard -> 'filters', '[]'::jsonb))
    loop
      field_name := coalesce(filter_item ->> 'field', '');
      op_name := coalesce(filter_item ->> 'op', '');
      filter_value := filter_item -> 'value';
      if op_name = '=='
         and field_name <> '__document_id__'
         and field_name ~ '^[A-Za-z_][A-Za-z0-9_]*$'
         and pg_catalog.jsonb_typeof(filter_value) in ('string', 'number', 'boolean') then
        fast_filters := fast_filters || pg_catalog.jsonb_build_object(field_name, filter_value);
      end if;
    end loop;

    for candidate in
      select d.path, d.doc_id, d.data, d.version
      from public.vastrram_documents d
      where d.collection_path = collection_name
        and d.data @> fast_filters
      order by d.path
    loop
      matched := true;
      for filter_item in select value from pg_catalog.jsonb_array_elements(coalesce(guard -> 'filters', '[]'::jsonb))
      loop
        field_name := coalesce(filter_item ->> 'field', '');
        op_name := coalesce(filter_item ->> 'op', '');
        filter_value := filter_item -> 'value';
        if field_name = '__document_id__' then
          actual_value := pg_catalog.to_jsonb(candidate.doc_id);
        elsif field_name <> '' then
          actual_value := candidate.data #> pg_catalog.string_to_array(field_name, '.');
        else
          raise exception 'Invalid VastrRam query guard field.';
        end if;

        if op_name = '==' then
          matched := matched and actual_value is not distinct from filter_value;
        elsif op_name = '!=' then
          matched := matched and actual_value is distinct from filter_value;
        elsif op_name = 'in' then
          if pg_catalog.jsonb_typeof(coalesce(filter_value, '[]'::jsonb)) <> 'array' then
            raise exception 'The VastrRam IN query guard requires an array value.';
          end if;
          matched := matched and exists (
            select 1
            from pg_catalog.jsonb_array_elements(coalesce(filter_value, '[]'::jsonb)) as arr(value)
            where arr.value = actual_value
          );
        elsif op_name in ('>=', '<=', '>', '<') then
          if actual_value is null or actual_value = 'null'::jsonb then
            matched := false;
          elsif op_name = '>=' then matched := matched and actual_value >= filter_value;
          elsif op_name = '<=' then matched := matched and actual_value <= filter_value;
          elsif op_name = '>' then matched := matched and actual_value > filter_value;
          else matched := matched and actual_value < filter_value;
          end if;
        else
          raise exception 'Unsupported VastrRam query guard operator: %', op_name;
        end if;
      end loop;
      if matched then
        current_paths := pg_catalog.array_append(current_paths, candidate.path);
      end if;
    end loop;

    for item in select value from pg_catalog.jsonb_array_elements(coalesce(guard -> 'docs', '[]'::jsonb))
    loop
      doc_path := coalesce(item ->> 'path', '');
      expected_version := coalesce(nullif(item ->> 'version', '')::bigint, 0);
      if not private.vastrram_valid_document_path(doc_path) then
        raise exception 'Invalid VastrRam query snapshot path: %', doc_path;
      end if;
      expected_paths := pg_catalog.array_append(expected_paths, doc_path);
      select d.version into current_version
      from public.vastrram_documents d
      where d.path = doc_path;
      if not found or current_version <> expected_version then
        raise exception using errcode = '40001', message = 'A related record changed while this action was being processed. Refresh and retry.';
      end if;
    end loop;

    select coalesce(pg_catalog.array_agg(p order by p), array[]::text[])
      into expected_paths from pg_catalog.unnest(expected_paths) as x(p);
    select coalesce(pg_catalog.array_agg(p order by p), array[]::text[])
      into current_paths from pg_catalog.unnest(current_paths) as x(p);
    if current_paths <> expected_paths then
      raise exception using errcode = '40001', message = 'Related records changed while this action was being processed. Refresh and retry.';
    end if;
  end loop;

  -- Apply document operations. The Phase 1 generated collection_path/doc_id
  -- columns are populated automatically from path; no table recreation is needed.
  for op in select value from pg_catalog.jsonb_array_elements(coalesce(p_ops, '[]'::jsonb))
  loop
    op_type := pg_catalog.lower(coalesce(op ->> 'type', ''));
    doc_path := coalesce(op ->> 'path', '');

    if not private.vastrram_valid_document_path(doc_path) then
      raise exception 'Invalid or unsupported VastrRam document path: %', doc_path;
    end if;

    select d.data into current_data
    from public.vastrram_documents d
    where d.path = doc_path
    for update;
    v_exists := found;
    doc_data := op -> 'data';

    if op_type = 'delete' then
      delete from public.vastrram_documents where path = doc_path;
      v_deleted := v_deleted + 1;
      continue;
    elsif op_type = 'create' then
      if v_exists then
        raise exception using errcode = '23505', message = 'VastrRam document already exists: ' || doc_path;
      end if;
      if pg_catalog.jsonb_typeof(doc_data) <> 'object' then
        raise exception 'Document data must be a JSON object: %', doc_path;
      end if;
      doc_data := private.vastrram_resolve_special_values(doc_data);
      insert into public.vastrram_documents (path, data, version, updated_at)
      values (doc_path, doc_data, 1, stamp);
      v_changed := v_changed + 1;
    elsif op_type in ('set', 'update') then
      if pg_catalog.jsonb_typeof(doc_data) <> 'object' then
        raise exception 'Document data must be a JSON object: %', doc_path;
      end if;
      if op_type = 'update' and not v_exists then
        raise exception 'Cannot update a missing VastrRam document: %', doc_path;
      end if;

      if v_exists and (coalesce((op ->> 'merge')::boolean, false) or op_type = 'update') then
        doc_data := private.vastrram_deep_merge(coalesce(current_data, '{}'::jsonb), doc_data);
      else
        doc_data := private.vastrram_resolve_special_values(doc_data);
      end if;

      insert into public.vastrram_documents (path, data, version, updated_at)
      values (doc_path, doc_data, 1, stamp)
      on conflict (path) do update
      set data = excluded.data,
          version = public.vastrram_documents.version + 1,
          updated_at = excluded.updated_at;
      v_changed := v_changed + 1;
    else
      raise exception 'Unsupported VastrRam document operation: %', op_type;
    end if;
  end loop;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'changed', v_changed,
    'deleted', v_deleted,
    'committed_at', stamp
  );
end;
$function$;

-- The overload is callable only by the authenticated admin or a trusted Netlify
-- service-role function. The function itself enforces the identity check above.
revoke all on function public.vastrram_commit_documents(jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.vastrram_commit_documents(jsonb, jsonb, jsonb) to authenticated, service_role;

comment on function public.vastrram_commit_documents(jsonb, jsonb, jsonb) is
  'VastrRam Firestore-compatible atomic transaction endpoint aligned with Phase 1 private admin config and JSONB document store.';

commit;

-- Read-only post-apply check. Expected: one 3-argument overload and RLS still enabled.
select
  p.proname as function_name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) as function_arguments,
  p.prosecdef as security_definer,
  c.relrowsecurity as table_rls_enabled
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
cross join pg_catalog.pg_class c
join pg_catalog.pg_namespace tn on tn.oid = c.relnamespace
where n.nspname = 'public'
  and p.proname = 'vastrram_commit_documents'
  and tn.nspname = 'public'
  and c.relname = 'vastrram_documents'
order by function_arguments;
