begin read only;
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
select p.external_id, s.status, s.last_error_code, s.next_attempt_at::text,
       (select count(*) from public.product_size_options o where o.product_id = p.id) as size_options
from checked c
join public.products p on p.external_id = c.external_id
  and p.source_id = 'dcafaf73-4320-4fa0-8ef2-1c2d189b9057'
  and p.active
join public.product_detail_sync s on s.product_id = p.id
order by 1;
rollback;
