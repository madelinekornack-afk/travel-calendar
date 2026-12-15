-- Applied 2026-12-14 through the Supabase MCP (migration "day_blocks_part").
-- A block dragged from the To do list with Option or Command held: one part
-- of a card. The card stays in the list and keeps its own date.
alter table public.day_blocks add column part boolean not null default false;
