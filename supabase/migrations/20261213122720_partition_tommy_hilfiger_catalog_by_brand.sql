begin;

set local lock_timeout = '3s';

do $$
declare
  v_target_id uuid;
  v_root_enabled boolean;
  v_catalog_url constant text := 'https://www.aboutyou.lt/c/vyrams/drabuziai-20290?brand=';
  v_target_url constant text := v_catalog_url ||
    'tommy-hilfiger-364%2Ctommy-jeans-428%2Ctommy-hilfiger-underwear-51900%2Ctommy-jeans-plus-80543';
  v_previous_url constant text := v_catalog_url ||
    'tommy-jeans-428%2Ctommy-hilfiger-364%2Ctommy-hilfiger-underwear-51900%2Ctommy-hilfiger-big-tall-106127%2Ctommy-jeans-plus-80543';
  v_part_keys constant text[] := array['brand-364', 'brand-428', 'brand-51900', 'brand-80543'];
  v_brands constant text[] := array[
    'tommy-hilfiger-364', 'tommy-jeans-428', 'tommy-hilfiger-underwear-51900', 'tommy-jeans-plus-80543'
  ];
begin
  if not pg_try_advisory_xact_lock(hashtextextended('catalog-collection-cycle-claim', 0)) then
    raise exception using
      errcode = '55P03',
      message = 'A catalog queue claim is in progress. Retry after it completes.';
  end if;

  select id into strict v_target_id
  from public.sync_targets
  where label = 'Tommy Hilfiger' and url = v_target_url and kind = 'category' and enabled
  for update;

  select enabled into strict v_root_enabled
  from public.catalog_target_parts
  where target_id = v_target_id and part_key = 'root' and url in (v_target_url, v_previous_url);

  if exists (
    select 1
    from public.catalog_target_parts part
    left join unnest(v_part_keys, v_brands) as expected(part_key, brand) using (part_key)
    where part.target_id = v_target_id and part.part_key <> 'root'
      and (
        (part.enabled and expected.part_key is null)
        or (expected.part_key is not null and part.url <> (v_catalog_url || expected.brand))
      )
  ) then
    raise exception 'Unexpected Tommy Hilfiger manifest. Inspect the active parts before changing them.';
  end if;

  if not v_root_enabled and (
    select count(*) = cardinality(v_part_keys)
    from public.catalog_target_parts
    where target_id = v_target_id and enabled and part_key = any(v_part_keys)
  ) then
    return;
  end if;

  if exists (
    select 1 from public.catalog_sync_cycles
    where target_id = v_target_id and status = 'running'
  ) then
    raise exception 'A Tommy Hilfiger cycle is still running. Wait for it to finish before changing its manifest.';
  end if;

  insert into public.catalog_target_parts as part (target_id, part_key, url, enabled, priority)
  select v_target_id, part_key, v_catalog_url || brand, true, (90 + 10 * position)::integer
  from unnest(v_part_keys, v_brands) with ordinality as expected(part_key, brand, position)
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
