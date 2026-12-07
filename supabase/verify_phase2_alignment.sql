-- Read-only verification for VastrRam v330 Phase 2 alignment.

select
  to_regprocedure('public.vastrram_commit_documents(jsonb,jsonb,jsonb)') is not null
    as three_argument_commit_rpc_exists,
  to_regprocedure('public.vastrram_public_read_document(text)') is not null
    as public_document_rpc_exists,
  to_regprocedure('public.vastrram_public_list_invoices(text)') is not null
    as public_invoice_list_rpc_exists;

select
  c.relrowsecurity as documents_rls_enabled,
  (select count(*) from public.vastrram_documents) as total_documents
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname = 'vastrram_documents';

select
  p.proname as function_name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) as function_arguments,
  grantee.rolname as allowed_role,
  privilege.privilege_type
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
cross join lateral pg_catalog.aclexplode(
  coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
) as privilege
join pg_catalog.pg_roles grantee on grantee.oid = privilege.grantee
where n.nspname = 'public'
  and (
    (p.proname = 'vastrram_commit_documents'
     and pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_ops jsonb, p_read_versions jsonb, p_query_guards jsonb')
    or p.proname in ('vastrram_public_read_document', 'vastrram_public_list_invoices')
  )
order by function_name, allowed_role;

select
  private.vastrram_is_admin() as is_admin_in_current_sql_editor_context,
  (select admin_user_id is not null from private.vastrram_config where singleton = true)
    as admin_uuid_configured;
-- Note: is_admin_in_current_sql_editor_context is normally false in SQL Editor because
-- SQL Editor is not running with the VastrRam browser user's JWT. Test actual login in staging.
