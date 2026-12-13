begin read only;

select part.part_key, part.enabled, part.url, target.requested_at
from public.sync_targets target
join public.catalog_target_parts part on part.target_id = target.id
where target.label = 'Tommy Hilfiger' and target.enabled and target.kind = 'category'
order by part.priority, part.part_key
limit 12;

select cycle.started_at, cycle.finished_at, cycle.status as cycle_status, cycle.reconciled_missing,
       run.products_count as cycle_unique_count, part.part_key, task.status as task_status, task.attempts,
       task.expected_total, task.completion_total, task.reconciliation_eligible, task.last_error
from public.sync_targets target
join lateral (
  select *
  from public.catalog_sync_cycles recent
  where recent.target_id = target.id
  order by recent.started_at desc
  limit 3
) cycle on true
join public.sync_runs run on run.id = cycle.sync_run_id
join public.catalog_collection_tasks task on task.cycle_id = cycle.id
join public.catalog_target_parts part on part.id = task.part_id
where target.label = 'Tommy Hilfiger' and target.enabled and target.kind = 'category'
order by cycle.started_at desc, part.priority, part.part_key
limit 15;

rollback;
