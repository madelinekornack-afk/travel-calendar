-- Applied 2026-12-08 through the Supabase MCP (migration "board_dividers").
-- Where each divider line ("——————" card) sits on the calendar's Board tab.
-- Lines are Notion cards, but the Board places them by hand instead of by date:
-- a line sits after one card (or before one, or at an index if both are gone).
create table public.board_dividers (
  notion_id text primary key,
  status text not null,
  after_id text,
  before_id text,
  idx integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.board_dividers enable row level security;

-- Same lock as the other calendar tables, without repeating the passphrase:
-- trips is readable only with the right x-trip-key header, so a caller who
-- can see any trip has the passphrase.
create policy board_dividers_gated on public.board_dividers
  for all
  using (exists (select 1 from public.trips))
  with check (exists (select 1 from public.trips));
