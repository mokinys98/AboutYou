begin read only;

with functions as (
  select
    to_regprocedure('public.finish_catalog_collection_task_with_coverage(uuid,uuid,boolean,integer,integer,integer,text,boolean,integer,integer,boolean)') as finish_with_coverage,
    to_regprocedure('public.finish_catalog_collection_task(uuid,uuid,boolean,integer,integer,integer,text,boolean,integer)') as legacy_finish
)
select
  finish_with_coverage is not null as coverage_rpc_installed,
  legacy_finish is not null as legacy_rpc_installed,
  coalesce(has_function_privilege('service_role', finish_with_coverage, 'EXECUTE'), false) as service_role_can_execute,
  coalesce(has_function_privilege('anon', finish_with_coverage, 'EXECUTE'), false) as anon_can_execute,
  coalesce(has_function_privilege('authenticated', finish_with_coverage, 'EXECUTE'), false) as authenticated_can_execute
from functions;

select target.label, cycle.status as cycle_status, task.status as task_status,
       task.expected_total, task.completion_total, task.reconciliation_eligible,
       cycle.reconciled_missing, task.completed_at
from public.catalog_collection_tasks task
join public.catalog_sync_cycles cycle on cycle.id = task.cycle_id
join public.sync_targets target on target.id = cycle.target_id
where target.url = 'https://www.aboutyou.lt/c/vyrams/sportas/sportiniai-batai-195847'
order by task.updated_at desc
limit 6;

rollback;
