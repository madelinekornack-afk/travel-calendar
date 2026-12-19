-- Applied 2026-12-18 through the Supabase MCP (migration "trips_done").
-- A timed calendar entry she checked off on the Day or Week timeline (her ask:
-- "i wana be able to check this off, its complete"). It shows faded there.
alter table public.trips add column done boolean not null default false;
