-- Siddiqi 360 — Migration: S27-0001 sequential codes + patient names
-- Run this in Supabase (dashboard -> SQL Editor -> New query -> paste -> Run)
-- on the EXISTING database, BEFORE testing the updated admin page.
-- It is safe to run more than once: every statement uses "if not exists"
-- / "or replace" / "on conflict do nothing" where applicable.
--
-- What it does:
--  1. Adds first_name, last_name, and surgery_date to access_codes.
--     Existing codes (e.g. SID-XXXXXX) keep working unchanged; their name
--     fields stay empty.
--  2. Creates the code_counters table and next_code_number() function
--     used by generate-code.js to hand out S27-0001, S27-0002, ... in
--     order, atomically, one sequence per year prefix.
--  3. Seeds each counter from the highest SYY-NNNN code already in the
--     table, so a future code can never collide with one issued earlier.

alter table access_codes
  add column if not exists first_name text,
  add column if not exists last_name text,
  add column if not exists surgery_date date;

create index if not exists idx_access_codes_name
  on access_codes (last_name, first_name);
create index if not exists idx_access_codes_surgery_date
  on access_codes (surgery_date);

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

-- Seed counters from any SYY-NNNN codes already present. If a counter
-- already exists for a prefix, leave it alone (it is ahead by design).
insert into code_counters (prefix, last_number)
select
  substr(code, 1, 3) as prefix,
  max(cast(substr(code, 5) as integer)) as last_number
from access_codes
where code ~ '^S[0-9]{2}-[0-9]{4}$'
group by substr(code, 1, 3)
on conflict (prefix) do nothing;

alter table access_codes enable row level security;
alter table code_counters enable row level security;
