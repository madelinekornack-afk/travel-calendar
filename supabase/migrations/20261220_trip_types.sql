-- Applied 2026-12-20 through the Supabase MCP (migration "trip_types").
-- The name and color of each kind of calendar entry (trips.created_by), so she
-- can rename a kind or change its color on the page (her ask 2026-12-20). The
-- key never changes: the page and import_gcal.js look for 'flight', 'hotel',
-- 'appt' and 'period' by key. A kind with no row keeps the page's default.
create table public.trip_types (
  calendar text not null check (calendar in ('personal', 'maxinomics')),
  key text not null,
  label text not null check (length(label) between 1 and 40),
  color text not null check (color ~ '^#[0-9A-Fa-f]{6}$'),
  updated_at timestamptz not null default now(),
  primary key (calendar, key)
);

alter table public.trip_types enable row level security;

-- Same lock as the other calendar tables, without repeating the passphrase:
-- trips is readable only with the right x-trip-key header (or Grok Bot's key),
-- so a caller who can see any trip may read and change these.
create policy trip_types_gated on public.trip_types
  for all
  using (exists (select 1 from public.trips))
  with check (exists (select 1 from public.trips));

-- Her ask: Trip, Flight and Hotel share one color. Softer colors on the
-- Personal tab; Appointment stays the dark yellow (it pairs with the light
-- yellow "out of the house" blocks). Maxinomics keeps its colors.
insert into public.trip_types (calendar, key, label, color) values
  ('personal', 'trip', 'Trip', '#A9C0D6'),
  ('personal', 'flight', 'Flight', '#A9C0D6'),
  ('personal', 'hotel', 'Hotel', '#A9C0D6'),
  ('personal', 'appt', 'Appointment', '#D9A441'),
  ('personal', 'plans', 'Plans', '#AFC2A0'),
  ('personal', 'maxi', 'Maxinomics', '#4A4F57'),
  ('personal', 'period', 'Period', '#B76E7E'),
  ('maxinomics', 'longform', 'Long form', '#C8664A'),
  ('maxinomics', 'short', 'Short', '#D9A441'),
  ('maxinomics', 'shoot', 'Shoot', '#3F7F8C'),
  ('maxinomics', 'event', 'Event', '#7A5C99'),
  ('maxinomics', 'ad', 'Advertisement', '#6B8E4E');
