create table if not exists google_accounts (
  id bigserial primary key,
  email text not null unique,
  refresh_token text not null,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- At most one connected account may be the primary (Calendar + Tasks) account.
create unique index if not exists google_accounts_primary_unique
  on google_accounts (is_primary)
  where is_primary;

-- Single-row cache: the latest nightly email triage result.
create table if not exists email_digest (
  id integer primary key default 1,
  computed_at timestamptz not null default now(),
  items jsonb not null,
  constraint email_digest_singleton check (id = 1)
);

-- Message ids dismissed from the dashboard's Email panel. Dashboard-side
-- only: does not touch the message or any label in Gmail itself.
create table if not exists dismissed_emails (
  message_id text primary key,
  dismissed_at timestamptz not null default now()
);

-- Single-row cache: the latest local "What's On in Hitchin" scrape.
-- Refreshed monthly (the listing barely changes), not nightly.
create table if not exists hitchin_events (
  id integer primary key default 1,
  computed_at timestamptz not null default now(),
  items jsonb not null,
  constraint hitchin_events_singleton check (id = 1)
);

-- Single-row cache: this week's family weekend day-trip suggestions.
-- Refreshed weekly, shown on demand via a popup rather than a panel.
create table if not exists day_trip_ideas (
  id integer primary key default 1,
  computed_at timestamptz not null default now(),
  items jsonb not null,
  constraint day_trip_ideas_singleton check (id = 1)
);

-- Dates the email triage lifted out of surfaced messages (a school's
-- non-uniform day, a payment deadline, an eBay "dispatch by") and shows on the
-- Calendar panel in their own colour. Keyed per message so triaging the same
-- email again updates the entry instead of duplicating it. Deadlines of
-- dismissed messages are hidden when read, not deleted here. hidden_at is set
-- when an entry is ticked away on the Calendar panel (null means showing).
-- It lives on the row so re-triaging the same email never brings it back.
create table if not exists email_dates (
  message_id text not null,
  event_date date not null,
  kind text not null check (kind in ('deadline', 'event')),
  event_time text,
  label text not null,
  source_from text not null default '',
  source_subject text not null default '',
  updated_at timestamptz not null default now(),
  hidden_at timestamptz,
  primary key (message_id, event_date, kind)
);

-- For databases created before hidden_at existed. A no-op otherwise.
alter table email_dates add column if not exists hidden_at timestamptz;

create index if not exists email_dates_event_date_idx on email_dates (event_date);
