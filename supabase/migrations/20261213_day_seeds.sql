-- Applied 2026-12-13 through the Supabase MCP (migration "day_seeds").
-- Which days already got their default 9am Workout block on the calendar's
-- Day and Week tabs. A day gets one once, so a workout she moves or removes
-- stays as she left it.
create table public.day_seeds (
  day date primary key,
  created_at timestamptz not null default now()
);

alter table public.day_seeds enable row level security;

-- Same lock as the other calendar tables: trips is readable only with the
-- right x-trip-key header, so a caller who can see any trip has the passphrase.
create policy day_seeds_gated on public.day_seeds
  for all
  using (exists (select 1 from public.trips))
  with check (exists (select 1 from public.trips));
