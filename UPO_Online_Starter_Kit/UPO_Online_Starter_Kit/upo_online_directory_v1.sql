-- UPO Online Player Directory V1
-- Isolated additive migration. Does not alter Admin, wallets, card inventory,
-- reward receipts, or the existing local save key.
begin;

create table if not exists public.upo_online_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default 'UPO PLAYER'
    check (char_length(display_name) between 1 and 22),
  avatar text not null default '👑'
    check (char_length(avatar) between 1 and 8),
  frame text not null default 'classic'
    check (frame in ('classic', 'gold', 'aurora', 'dongson')),
  equipped_title text not null default 'TÂN BINH'
    check (char_length(equipped_title) between 1 and 40),
  total_power integer not null default 0
    check (total_power between 0 and 100000000),
  card_count integer not null default 0
    check (card_count between 0 and 100000),
  is_public boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists upo_online_profiles_power_idx
  on public.upo_online_profiles (total_power desc, updated_at desc)
  where is_public = true;

create index if not exists upo_online_profiles_name_idx
  on public.upo_online_profiles (lower(display_name))
  where is_public = true;

alter table public.upo_online_profiles alter column is_public set default false;

alter table public.upo_online_profiles enable row level security;
revoke all on table public.upo_online_profiles from anon, authenticated;
grant select, insert, update, delete on table public.upo_online_profiles to service_role;

comment on table public.upo_online_profiles is
  'UPO Online public profile directory. Isolated from existing player and Admin tables. POWER is client-reported until server-authoritative inventory sync is implemented.';

commit;
