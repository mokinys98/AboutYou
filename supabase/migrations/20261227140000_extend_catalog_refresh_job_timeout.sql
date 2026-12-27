begin;
set local lock_timeout = '3s';

do $migration$
declare
  job_row cron.job%rowtype;
  updated_command text;
begin
  select * into strict job_row from cron.job
  where jobname = 'catalog-read-model-refresh'
    and username = current_user and database = current_database()
    and active and schedule = '*/5 * * * *';

  if regexp_replace(trim(job_row.command), '[[:space:]]+', '', 'g')
     not in (
       'setstatement_timeout=''5min'';setlock_timeout=''3s'';selectpublic.process_catalog_items_read_refresh();',
       'setstatement_timeout=''7min'';setlock_timeout=''3s'';selectpublic.process_catalog_items_read_refresh();'
     ) then
    raise exception 'Unexpected catalog refresh command. Inspect cron.job before changing it.';
  end if;
  updated_command := replace(job_row.command, '''5min''', '''7min''');
  if updated_command <> job_row.command then
    perform cron.alter_job(job_row.jobid, command => updated_command);
  end if;
  if not exists (
    select 1 from cron.job
    where jobid = job_row.jobid and jobname = job_row.jobname
      and schedule = job_row.schedule and active and command = updated_command
      and username = job_row.username and database = job_row.database
  ) then
    raise exception 'Catalog refresh job verification failed';
  end if;
end
$migration$;
commit;
