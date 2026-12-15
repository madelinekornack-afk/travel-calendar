-- Applied 2026-12-14 through the Supabase MCP (migration "day_seeds_kind").
-- day_seeds now remembers more than one daily block: the 9am Workout (every
-- row so far) and the 7pm Meditate.
alter table public.day_seeds add column kind text not null default 'workout';
alter table public.day_seeds drop constraint day_seeds_pkey;
alter table public.day_seeds add primary key (kind, day);
