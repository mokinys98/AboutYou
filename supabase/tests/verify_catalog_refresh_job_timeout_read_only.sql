begin read only;
select jobname, active, schedule, command
from cron.job where jobname = 'catalog-read-model-refresh';

select requested_version, completed_version, last_status, last_error
from public.catalog_read_model_refresh_state where singleton;

select started_at, completed_at, outcome, duration_ms, failure_phase, error_sqlstate
from public.catalog_refresh_runs
where outcome in ('refreshed','failed')
order by started_at desc limit 12;
rollback;
