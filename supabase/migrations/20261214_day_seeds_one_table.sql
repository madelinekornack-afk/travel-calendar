-- Applied 2026-12-14 through the Supabase MCP.
-- The Walk's record joins the other daily blocks in day_seeds, which gains
-- the block each one is. walk_seeds is dropped once the new page is live.
alter table public.day_seeds add column block_id uuid;
insert into public.day_seeds (kind, day, block_id)
  select 'walk', day, block_id from public.walk_seeds
  on conflict (kind, day) do nothing;

-- After the page was live:
-- drop table public.walk_seeds;
