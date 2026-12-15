-- Applied 2026-12-14 through the Supabase MCP (migration "walk_seeds").
-- Which days got their default 4pm Walk block on the calendar's Day and Week
-- tabs, and which block it is. A day gets one once, so a walk she moves or
-- removes stays as she left it. block_id lets the page take back a walk she
-- never touched when an appointment or travel lands on that day later.
create table public.walk_seeds (
  day date primary key,
  block_id uuid,
  created_at timestamptz not null default now()
);

alter table public.walk_seeds enable row level security;

-- Same lock as the other calendar tables: trips is readable only with the
-- right x-trip-key header, so a caller who can see any trip has the passphrase.
create policy walk_seeds_gated on public.walk_seeds
  for all
  using (exists (select 1 from public.trips))
  with check (exists (select 1 from public.trips));
