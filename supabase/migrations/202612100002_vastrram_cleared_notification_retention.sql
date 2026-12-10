-- VastrRam v345: 90-day retention for cleared notification history only.
-- This function never touches customers, orders, payments, allocations, advances,
-- payment edit history, or other audit collections.

begin;

do $preflight$
begin
  if to_regclass('public.vastrram_documents') is null then
    raise exception 'VastrRam table public.vastrram_documents is missing; retention migration stopped.';
  end if;
end;
$preflight$;

create or replace function public.vastrram_prune_cleared_notifications(
  p_cutoff_epoch bigint,
  p_limit integer default 2000
)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 2000), 5000));
  v_deleted integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'VastrRam server maintenance access is required.';
  end if;
  if p_cutoff_epoch is null or p_cutoff_epoch < 946684800 or p_cutoff_epoch > extract(epoch from pg_catalog.clock_timestamp())::bigint then
    raise exception 'Invalid VastrRam notification retention cutoff.';
  end if;

  with candidates as (
    select d.ctid
    from public.vastrram_documents d
    where d.collection_path = 'settings/notifications/history'
      and pg_catalog.jsonb_typeof(d.data -> 'clearedAt') = 'object'
      and (d.data -> 'clearedAt' ->> 'seconds') ~ '^-?[0-9]+$'
      and (d.data -> 'clearedAt' ->> 'seconds')::bigint < p_cutoff_epoch
    order by (d.data -> 'clearedAt' ->> 'seconds')::bigint asc, d.path asc
    limit v_limit
    for update skip locked
  ), removed as (
    delete from public.vastrram_documents d
    using candidates c
    where d.ctid = c.ctid
    returning 1
  )
  select count(*)::integer into v_deleted from removed;

  return v_deleted;
end;
$function$;

revoke all on function public.vastrram_prune_cleared_notifications(bigint, integer) from public;
revoke all on function public.vastrram_prune_cleared_notifications(bigint, integer) from anon;
revoke all on function public.vastrram_prune_cleared_notifications(bigint, integer) from authenticated;
grant execute on function public.vastrram_prune_cleared_notifications(bigint, integer) to service_role;

commit;
