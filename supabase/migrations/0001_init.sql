-- Twitch Instance Manager — initial schema
-- Agency profiles + up to 12 connected Twitch accounts each.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- profiles: one agency workspace per auth user
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  agency_name  text not null check (char_length(agency_name) between 2 and 60),
  created_at   timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles: read own"
  on public.profiles for select
  using (id = (select auth.uid()));

create policy "profiles: insert own"
  on public.profiles for insert
  with check (id = (select auth.uid()));

create policy "profiles: update own"
  on public.profiles for update
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- twitch_accounts: connected Twitch identities, tokens encrypted at rest
-- ---------------------------------------------------------------------------
create table if not exists public.twitch_accounts (
  id                 uuid primary key default gen_random_uuid(),
  profile_id         uuid not null references public.profiles (id) on delete cascade,
  twitch_user_id     text not null,
  login              text not null,
  display_name       text not null,
  avatar_url         text,
  slot               smallint not null check (slot between 1 and 12),
  -- AES-256-GCM payloads, opaque to Postgres. Never selectable by `authenticated`.
  access_token_enc   text not null,
  refresh_token_enc  text not null,
  scopes             text[] not null default '{}',
  expires_at         timestamptz not null,
  status             text not null default 'ok' check (status in ('ok', 'needs_reauth')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (profile_id, twitch_user_id),
  unique (profile_id, slot)
);

create index if not exists twitch_accounts_profile_slot_idx
  on public.twitch_accounts (profile_id, slot);

alter table public.twitch_accounts enable row level security;

create policy "accounts: read own"
  on public.twitch_accounts for select
  using (profile_id = (select auth.uid()));

create policy "accounts: delete own"
  on public.twitch_accounts for delete
  using (profile_id = (select auth.uid()));

create policy "accounts: update own"
  on public.twitch_accounts for update
  using (profile_id = (select auth.uid()))
  with check (profile_id = (select auth.uid()));

-- Inserts happen server-side only (service role bypasses RLS): the OAuth
-- callback is the sole writer of token material. No insert policy on purpose.

-- Row-level security is not column-level. Strip token columns from the
-- browser-facing role so a compromised anon key still cannot read them.
revoke select (access_token_enc, refresh_token_enc) on public.twitch_accounts from authenticated;
revoke select (access_token_enc, refresh_token_enc) on public.twitch_accounts from anon;
revoke update (access_token_enc, refresh_token_enc, profile_id, twitch_user_id)
  on public.twitch_accounts from authenticated;

-- ---------------------------------------------------------------------------
-- Hard cap of 12 accounts per profile, enforced in the database
-- ---------------------------------------------------------------------------
create or replace function public.enforce_account_cap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  account_count integer;
begin
  select count(*) into account_count
  from public.twitch_accounts
  where profile_id = new.profile_id;

  if account_count >= 12 then
    raise exception 'account cap reached: a profile may connect at most 12 Twitch accounts'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

drop trigger if exists twitch_accounts_cap on public.twitch_accounts;
create trigger twitch_accounts_cap
  before insert on public.twitch_accounts
  for each row execute function public.enforce_account_cap();

-- ---------------------------------------------------------------------------
-- updated_at touch
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists twitch_accounts_touch on public.twitch_accounts;
create trigger twitch_accounts_touch
  before update on public.twitch_accounts
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Auto-create a profile row when a user signs up
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, agency_name)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'agency_name', ''), 'My Agency')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
