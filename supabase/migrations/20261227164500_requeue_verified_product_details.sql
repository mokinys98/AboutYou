begin;
set local lock_timeout = '3s';
with checked(external_id, error_code) as (values
  ('32498532', 'unknown_size_type:groupedSizes'),
  ('13381285', 'invalid_color_option:0'),
  ('22911090', 'unknown_size_type:groupedSizes'),
  ('28350216', 'unknown_size_type:groupedSizes'),
  ('28379401', 'unknown_size_type:groupedSizes'),
  ('28322746', 'unknown_size_type:groupedSizes'),
  ('31792054', 'unknown_size_type:groupedSizes'),
  ('24771030', 'unknown_size_type:groupedSizes'),
  ('29055705', 'unknown_size_type:groupedSizes'),
  ('31096272', 'unknown_size_type:groupedSizes'),
  ('31798471', 'unknown_size_type:groupedSizes'),
  ('26562556', 'unknown_size_type:groupedSizes'),
  ('28350756', 'unknown_size_type:groupedSizes'),
  ('32241582', 'unknown_size_type:groupedSizes'),
  ('32887163', 'unknown_size_type:groupedSizes'),
  ('21918873', 'product_detail_redirected'),
  ('25191520', 'product_detail_redirected'),
  ('31955087', 'product_detail_redirected'),
  ('10432255', 'product_detail_redirected'),
  ('24692530', 'product_detail_redirected')
)
update public.product_detail_sync s
set status = 'pending', next_attempt_at = now(), updated_at = now(), attempt_count = 0
from checked c
join public.products p on p.external_id = c.external_id
  and p.source_id = 'dcafaf73-4320-4fa0-8ef2-1c2d189b9057'
  and p.active
where s.product_id = p.id and s.product_active and s.parser_version = 5
  and s.lease_token is null and s.lease_until is null
  and s.last_error_code = c.error_code
  and s.updated_at < '2026-12-27 16:40:00+00'
  and ((s.status = 'blocked_schema' and c.error_code <> 'product_detail_redirected')
    or (s.status = 'source_unavailable' and c.error_code = 'product_detail_redirected'
        and p.last_seen_at > s.updated_at and p.product_url = s.source_url))
returning p.external_id, s.status;
commit;
