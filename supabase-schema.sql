-- Siddiqi 360 — Access Codes + Sequential Code Counter
-- Run this once in a NEW Supabase project, in the SQL Editor
-- (Supabase dashboard -> SQL Editor -> New query -> paste -> Run).
-- For an EXISTING database that already has access_codes, run
-- supabase-migration-s27-names.sql instead — it adds the same columns
-- and counter without recreating the table.
--
-- Design: patient first/last name and surgery date are stored on the
-- backend only, for staff use. They are never sent to the patient-facing
-- app. The patient app only sends the code itself to validate-code, which
-- checks that the code exists with status 'active'. The office keeps the
-- name-to-code mapping here in this table.
--
-- Confirm with the practice's compliance contact whether a Business
-- Associate Agreement is needed for Supabase, and keep staff access
-- limited to the Netlify Functions below (service role key, server-side
-- only — never shipped to the app or committed to GitHub).

create table if not exists access_codes (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  status text not null default 'active' check (status in ('active', 'revoked')),
  first_name text,
  last_name text,
  surgery_date date,
  note text,
  created_at timestamptz not null default now(),
  redemption_count integer not null default 0,
  last_used_at timestamptz
);

-- Speeds up the sign-in lookup (every patient sign-in queries by code)
create index if not exists idx_access_codes_code on access_codes (code);
create index if not exists idx_access_codes_name on access_codes (last_name, first_name);
create index if not exists idx_access_codes_surgery_date on access_codes (surgery_date);

-- Sequential numbering: one counter per year prefix, e.g. 'S27'.
-- generate-code.js calls next_code_number() to claim the next number
-- atomically, so two staff members generating at the same moment cannot
-- receive the same number. Gaps are possible if an insert later fails;
-- that is expected and harmless.
create table if not exists code_counters (
  prefix text primary key,
  last_number integer not null default 0,
  updated_at timestamptz not null default now()
);

create or replace function next_code_number(p_prefix text)
returns integer
language plpgsql
as $$
declare
  n integer;
begin
  loop
    update code_counters
      set last_number = last_number + 1, updated_at = now()
      where prefix = p_prefix
      returning last_number into n;
    if found then
      return n;
    end if;
    begin
      insert into code_counters (prefix, last_number)
      values (p_prefix, 1)
      returning last_number into n;
      return n;
    exception when unique_violation then
      -- Another transaction inserted the row first; loop and update it.
    end;
  end loop;
end;
$$;

-- Row Level Security: locked down by default. The Netlify functions use a
-- separate "service role" key (kept secret, never shipped to the app) that
-- bypasses RLS entirely, so patients and the public can never query this
-- table directly — only through the validate/generate/list/revoke functions.
alter table access_codes enable row level security;
alter table code_counters enable row level security;
