-- Applied 2026-12-21 through the Supabase MCP (migration "trip_types_order").
-- She can add and delete categories now (her ask 2026-12-20). A new one gets a
-- made-up key ("c-" and a few letters) and goes to the end of its calendar's
-- list. The key is also a CSS class on the page, so it stays plain.
alter table public.trip_types
  add column position integer not null default 0,
  add column created_at timestamptz not null default now();

alter table public.trip_types
  add constraint trip_types_key_format check (key ~ '^[a-z][a-z0-9-]{0,30}$');

update public.trip_types set position = case key
  when 'trip' then 0 when 'flight' then 1 when 'hotel' then 2 when 'appt' then 3
  when 'plans' then 4 when 'maxi' then 5 when 'period' then 6
  when 'longform' then 0 when 'short' then 1 when 'shoot' then 2 when 'event' then 3 when 'ad' then 4
  else position end;
