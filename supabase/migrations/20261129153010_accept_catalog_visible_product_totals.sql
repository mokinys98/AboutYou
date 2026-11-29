begin;

alter table public.catalog_collection_tasks
  add column if not exists completion_total integer check (completion_total > 0),
  add column if not exists reconciliation_eligible boolean not null default false;

comment on column public.catalog_collection_tasks.completion_total is
  'Denominator used for this attempt. expected_total retains the source pagination total.';
comment on column public.catalog_collection_tasks.reconciliation_eligible is
  'True only when the finishing attempt qualifies for missing-product reconciliation.';

create or replace function public.finish_catalog_collection_task_with_coverage(
  p_task_id uuid, p_lease_token uuid, p_complete boolean, p_expected_total integer,
  p_collected_count integer, p_pages_count integer, p_error text,
  p_rate_limited boolean, p_retry_after_seconds integer,
  p_completion_total integer, p_reconciliation_eligible boolean
) returns public.catalog_task_status
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_task public.catalog_collection_tasks%rowtype;
  v_cycle public.catalog_sync_cycles%rowtype;
  v_status public.catalog_task_status;
  v_delay interval;
  v_completion_total integer;
  v_unique_count integer;
  v_pages integer;
  v_reconcile_missing boolean;
begin
  select * into v_task from public.catalog_collection_tasks
  where id = p_task_id and status = 'processing' and lease_token = p_lease_token and lease_until >= now()
  for update;
  if not found then raise exception 'Catalog task lease is missing or expired'; end if;

  select * into v_cycle from public.catalog_sync_cycles where id = v_task.cycle_id for update;

  if p_completion_total between 1 and p_expected_total then
    v_completion_total := p_completion_total;
  end if;
  if p_complete and p_rate_limited is not true and p_error is null
      and p_collected_count >= ceil(v_completion_total * 0.99) then
    v_status := 'completed';
  elsif v_task.attempts >= 5 then
    v_status := 'blocked';
  else
    v_status := 'retryable';
  end if;

  v_delay := case v_task.attempts when 1 then interval '5 minutes' when 2 then interval '15 minutes' else interval '60 minutes' end;
  update public.catalog_collection_tasks
  set status = v_status,
      expected_total = p_expected_total,
      completion_total = v_completion_total,
      collected_count = greatest(collected_count, p_collected_count),
      pages_count = greatest(pages_count, p_pages_count),
      next_attempt_at = case when v_status = 'retryable' then now() + v_delay else next_attempt_at end,
      lease_token = null, lease_until = null, last_error = p_error,
      completed_at = case when v_status = 'completed' then now() else null end,
      -- The stored collected_count includes writes from earlier attempts.
      reconciliation_eligible = v_status = 'completed' and p_reconciliation_eligible is true
        and v_completion_total = p_expected_total and p_collected_count >= p_expected_total,
      updated_at = now()
  where id = p_task_id;

  if p_rate_limited then
    insert into public.catalog_source_pauses(source_id, paused_until, reason)
    values (v_cycle.source_id, now() + greatest(coalesce(p_retry_after_seconds, 0), 3600) * interval '1 second', coalesce(p_error, 'ABOUT YOU rate limited'))
    on conflict (source_id) do update
      set paused_until = greatest(catalog_source_pauses.paused_until, excluded.paused_until),
          reason = excluded.reason, updated_at = now();
  end if;

  if not exists (
    select 1 from public.catalog_collection_tasks
    where cycle_id = v_cycle.id and status not in ('completed', 'blocked')
  ) then
    select count(*) into v_unique_count
    from public.sync_target_products where target_id = v_cycle.target_id and last_seen_run_id = v_cycle.sync_run_id;
    select coalesce(sum(pages_count), 0) into v_pages
    from public.catalog_collection_tasks where cycle_id = v_cycle.id;
    select coalesce(bool_and(reconciliation_eligible), false) into v_reconcile_missing
    from public.catalog_collection_tasks where cycle_id = v_cycle.id and status = 'completed';

    if exists (
      select 1 from public.catalog_collection_tasks where cycle_id = v_cycle.id and status = 'blocked'
    ) then
      update public.catalog_sync_cycles
      set status = 'partial', finished_at = now(), error = 'One or more catalog manifest parts were blocked.',
          reconciled_missing = false
      where id = v_cycle.id;
      perform public.finish_sync_run_with_policy(
        v_cycle.sync_run_id, 'partial', v_pages, v_unique_count,
        'One or more catalog manifest parts were blocked.', false
      );
    else
      update public.catalog_sync_cycles
      set status = 'success', finished_at = now(), error = null,
          reconciled_missing = v_reconcile_missing
      where id = v_cycle.id;
      perform public.finish_sync_run_with_policy(
        v_cycle.sync_run_id, 'success', v_pages, v_unique_count, null, v_reconcile_missing
      );
    end if;
  end if;
  return v_status;
end $$;

create or replace function public.finish_catalog_collection_task(
  p_task_id uuid, p_lease_token uuid, p_complete boolean, p_expected_total integer,
  p_collected_count integer, p_pages_count integer, p_error text default null,
  p_rate_limited boolean default false, p_retry_after_seconds integer default null
) returns public.catalog_task_status
language sql security invoker set search_path = public, pg_temp as $$
  select public.finish_catalog_collection_task_with_coverage(
    p_task_id, p_lease_token, p_complete, p_expected_total, p_collected_count, p_pages_count,
    p_error, p_rate_limited, p_retry_after_seconds, p_expected_total,
    p_complete is true and p_collected_count >= p_expected_total
  );
$$;

revoke all on function public.finish_catalog_collection_task_with_coverage(
  uuid, uuid, boolean, integer, integer, integer, text, boolean, integer, integer, boolean
) from public, anon, authenticated;
grant execute on function public.finish_catalog_collection_task_with_coverage(
  uuid, uuid, boolean, integer, integer, integer, text, boolean, integer, integer, boolean
) to service_role;

notify pgrst, 'reload schema';

commit;
