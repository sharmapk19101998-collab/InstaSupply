-- =============================================================================
-- Migration 0005: Concurrent Outbox Leasing (SKIP LOCKED), Escalation & Cron
-- =============================================================================

create or replace function public.claim_due_refund_jobs(p_limit integer default 25)
returns setof public.refund_outbox
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with due as (
    select ro.id
    from public.refund_outbox ro
    where ro.status in ('pending', 'retry_scheduled')
      and ro.next_retry_at <= now()
    order by ro.created_at asc
    limit p_limit
    for update skip locked
  )
  update public.refund_outbox ro
  set
    -- 2-minute lease prevents concurrent workers from double-processing
    next_retry_at = now() + interval '2 minutes',
    updated_at = now()
  from due
  where ro.id = due.id
  returning ro.*;
end;
$$;
grant execute on function public.claim_due_refund_jobs(integer) to service_role;

create or replace function public.record_refund_manual_escalation(
  p_order_id uuid,
  p_outbox_id uuid,
  p_error text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.ops_audit_flags (flag_type, order_id, details)
  values (
    'refund_manual_escalation',
    p_order_id,
    jsonb_build_object('outbox_id', p_outbox_id, 'error', p_error)
  );
end;
$$;
grant execute on function public.record_refund_manual_escalation(uuid, uuid, text) to service_role;

-- Schedule pure-SQL timeouts every minute if pg_cron is enabled
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if not exists (select 1 from cron.job where jobname = 'instasupply-due-timeouts') then
      perform cron.schedule(
        'instasupply-due-timeouts',
        '* * * * *',
        'select public.process_due_timeouts();'
      );
    end if;
  end if;
exception
  when undefined_table or insufficient_privilege then
    null;
end $$;
