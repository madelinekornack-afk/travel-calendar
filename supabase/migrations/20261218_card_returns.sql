-- Applied 2026-12-18 through the Supabase MCP (migration "card_returns").
-- Board cards that go back to Today on a later day. When the calendar moves
-- a Now or Today card to a later day, the card goes to Next and a row here
-- says which day it comes back. Only the notion-day function reads or
-- writes it (service role), so RLS is on with no policies, like app_secrets.
create table public.card_returns (
  card_id text primary key,
  day date not null,
  created_at timestamptz not null default now()
);

alter table public.card_returns enable row level security;
