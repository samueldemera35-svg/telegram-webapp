-- CoinMiner schema for PostgreSQL / Supabase.
-- Run this once in the Supabase SQL editor (or via AppJet's SQL review) before
-- pointing DATABASE_URL at a new database.

create table if not exists public.users (
  telegram_id          text primary key,
  username             text,
  first_name           text,
  last_name            text,
  photo_url            text,
  language_code        text,
  balance              numeric(18, 2) not null default 0 check (balance >= 0),
  level                integer not null default 1 check (level between 1 and 20),
  total_mined          numeric(18, 2) not null default 0 check (total_mined >= 0),
  session_started_at   timestamptz,
  session_rate         numeric(18, 4),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- Matches the leaderboard ORDER BY: balance DESC, total_mined DESC, telegram_id ASC.
create index if not exists users_leaderboard_idx
  on public.users (balance desc, total_mined desc, telegram_id asc);

-- The Express backend talks to Postgres with the server-side DATABASE_URL role.
-- Enabling RLS with no client policies keeps the table private to the anon and
-- authenticated Supabase API keys; do not add public policies for this table.
alter table public.users enable row level security;
