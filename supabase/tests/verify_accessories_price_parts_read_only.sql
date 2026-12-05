begin read only;

select t.enabled as target_enabled, t.requested_at, p.part_key, p.enabled, p.priority, p.url
from public.sync_targets t
join public.catalog_target_parts p on p.target_id = t.id
where t.label = 'Aksesuarai' and t.url = 'https://www.aboutyou.lt/c/vyrams/aksesuarai-20211'
order by p.priority, p.part_key
limit 12;

select c.started_at, c.finished_at, c.status as cycle_status, c.reconciled_missing,
       r.products_count as cycle_unique_count, p.part_key, q.status as task_status,
       q.attempts, q.expected_total, q.completion_total, q.reconciliation_eligible, q.last_error
from public.sync_targets t
join lateral (
  select *
  from public.catalog_sync_cycles z
  where z.target_id = t.id
  order by z.started_at desc
  limit 3
) c on true
join public.sync_runs r on r.id = c.sync_run_id
join public.catalog_collection_tasks q on q.cycle_id = c.id
join public.catalog_target_parts p on p.id = q.part_id
where t.label = 'Aksesuarai' and t.url = 'https://www.aboutyou.lt/c/vyrams/aksesuarai-20211'
order by c.started_at desc, p.priority, p.part_key
limit 15;

rollback;
