-- Applied 2026-12-15 through the Supabase MCP (migration "day_blocks_tags_notes").
-- Tags and notes on a block that is only on the calendar. A block tied to a
-- Notion card uses the card's own tags and notes.
alter table public.day_blocks
  add column tags text[] not null default '{}',
  add column notes text not null default '';
