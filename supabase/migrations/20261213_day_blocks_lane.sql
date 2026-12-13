-- Applied 2026-12-13 through the Supabase MCP (migration "day_blocks_lane").
-- Which side a block sits on when it overlaps others on the Day and Week
-- timelines: lower is further left. Null means by start time (the old way).
-- Set when she drags a block to the left or right half of its day.
alter table public.day_blocks add column if not exists lane double precision;
comment on column public.day_blocks.lane is 'Side among overlapping blocks on the Day/Week timeline: lower sits further left. Null = by start time.';
notify pgrst, 'reload schema';
