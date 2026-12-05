begin;

set local lock_timeout = '10s';

do $$
declare
  v_target_id uuid;
  v_root_enabled boolean;
  v_root_url constant text := 'https://www.aboutyou.lt/c/vyrams/aksesuarai-20211';
  v_low_key constant text := 'price-0000-3500';
  v_high_key constant text := 'price-3000-plus';
  v_low_url constant text := v_root_url || '?prices=0-3500';
  v_high_url constant text := v_root_url || '?prices=3000-99999999';
begin
  -- Serialize manifest changes with the creation and claiming of cycle tasks.
  perform pg_advisory_xact_lock(hashtextextended('catalog-collection-cycle-claim', 0));

  select id into strict v_target_id
  from public.sync_targets
  where label = 'Aksesuarai' and url = v_root_url and kind = 'category' and enabled
  for update;

  select enabled into strict v_root_enabled
  from public.catalog_target_parts
  where target_id = v_target_id and part_key = 'root' and url = v_root_url;

  if exists (
    select 1
    from public.catalog_target_parts
    where target_id = v_target_id and (
      (enabled and part_key not in ('root', v_low_key, v_high_key))
      or (part_key = v_low_key and url <> v_low_url)
      or (part_key = v_high_key and url <> v_high_url)
    )
  ) then
    raise exception 'Unexpected Aksesuarai manifest. Inspect the active parts before changing them.';
  end if;

  if not v_root_enabled and (
    select count(*) = 2
    from public.catalog_target_parts
    where target_id = v_target_id and enabled and part_key in (v_low_key, v_high_key)
  ) then
    return;
  end if;

  if exists (
    select 1 from public.catalog_sync_cycles
    where target_id = v_target_id and status = 'running'
  ) then
    raise exception 'An Aksesuarai cycle is still running. Wait for it to finish before changing its manifest.';
  end if;

  -- Overlap between EUR 30 and EUR 35 reduces the risk from price changes
  -- between attempts. The worker skips missing-product reconciliation.
  insert into public.catalog_target_parts as part (target_id, part_key, url, enabled, priority)
  values
    (v_target_id, v_low_key, v_low_url, true, 100),
    (v_target_id, v_high_key, v_high_url, true, 110)
  on conflict (target_id, part_key) do update
  set enabled = excluded.enabled, priority = excluded.priority, updated_at = now()
  where (part.enabled, part.priority) is distinct from (excluded.enabled, excluded.priority);

  update public.catalog_target_parts
  set enabled = false, updated_at = now()
  where target_id = v_target_id and part_key = 'root' and enabled;

  update public.sync_targets
  set requested_at = now(), updated_at = now()
  where id = v_target_id;
end
$$;

commit;
