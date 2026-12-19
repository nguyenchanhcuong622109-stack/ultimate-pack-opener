-- UPO Online Authoritative Inventory V1
-- Additive foundation for server-verified card ownership and POWER.
-- Does not modify local saves, Admin tables, wallets, reward receipts, or existing gameplay.
-- IMPORTANT: reward-receipt cards can be imported by trusted server code. Do not mark the
-- full collection POWER authoritative until normal pack opening and evolution are server-owned.

begin;

create table if not exists public.upo_online_cards (
  card_instance_id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  card_id text not null check (char_length(card_id) between 1 and 100),
  pack_key text not null check (char_length(pack_key) between 1 and 40),
  rarity text not null check (rarity in (
    'Common','Uncommon','Rare','Epic','Legendary','Mythic',
    'Divine','Boss','Secret','Celestival','Transcendent','Limited'
  )),
  variant text not null default 'Normal'
    check (variant in ('Normal','Foil','Holographic','Animated','Aurora','Glitch')),
  base_power integer not null check (base_power between 0 and 600),
  power integer not null check (power between 0 and 600),
  star_level smallint not null default 1 check (star_level between 1 and 10),
  obtained_via text not null default 'server'
    check (obtained_via in ('pack','gift','redeem','event','admin','migration','server')),
  source_reference text,
  acquired_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Keep legacy reported POWER visible until all acquisition paths are server-owned.
-- Verified aggregates are stored separately during the staged migration.
alter table public.upo_online_profiles
  add column if not exists verified_total_power integer not null default 0
    check (verified_total_power between 0 and 100000000),
  add column if not exists verified_card_count integer not null default 0
    check (verified_card_count between 0 and 100000),
  add column if not exists verified_inventory_updated_at timestamptz;

create index if not exists upo_online_cards_user_idx
  on public.upo_online_cards (user_id);
alter table public.upo_online_cards
  add column if not exists card_data jsonb not null default '{}'::jsonb;

create index if not exists upo_online_cards_user_power_idx
  on public.upo_online_cards (user_id, power desc);
create index if not exists upo_online_cards_user_card_idx
  on public.upo_online_cards (user_id, card_id);
create unique index if not exists upo_online_cards_source_unique_idx
  on public.upo_online_cards (user_id, obtained_via, source_reference);

alter table public.upo_online_cards enable row level security;
revoke all on public.upo_online_cards from public, anon, authenticated;
grant select, insert, update, delete on public.upo_online_cards to service_role;

-- Keep the public directory's aggregate fields in sync with the protected inventory.
-- The function has a fixed search_path and can only be invoked by its table trigger.
create or replace function public.upo_recalculate_online_profile_power()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  affected_user uuid;
  calculated_power bigint;
  calculated_count bigint;
begin
  -- Recalculate the old owner as well if a trusted server operation ever
  -- transfers a row by changing user_id.
  if tg_op = 'UPDATE' and old.user_id is distinct from new.user_id then
    affected_user := old.user_id;
    select coalesce(sum(c.power), 0), count(*)
      into calculated_power, calculated_count
      from public.upo_online_cards c
     where c.user_id = affected_user;
    update public.upo_online_profiles
       set verified_total_power = least(calculated_power, 100000000)::integer,
           verified_card_count = least(calculated_count, 100000)::integer,
           verified_inventory_updated_at = now(),
           updated_at = now()
     where user_id = affected_user;
  end if;

  if tg_op = 'DELETE' then affected_user := old.user_id;
  else affected_user := new.user_id; end if;

  select coalesce(sum(c.power), 0), count(*)
    into calculated_power, calculated_count
    from public.upo_online_cards c
   where c.user_id = affected_user;

  update public.upo_online_profiles
     set verified_total_power = least(calculated_power, 100000000)::integer,
         verified_card_count = least(calculated_count, 100000)::integer,
         verified_inventory_updated_at = now(),
         updated_at = now()
   where user_id = affected_user;

  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;

revoke all on function public.upo_recalculate_online_profile_power() from public, anon, authenticated;
 
-- If a profile is created after reward cards have already been imported,
-- initialize its aggregate once. This is INSERT-only to avoid recursive updates.
create or replace function public.upo_initialize_online_profile_power()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  calculated_power bigint;
  calculated_count bigint;
begin
  select coalesce(sum(c.power), 0), count(*)
    into calculated_power, calculated_count
    from public.upo_online_cards c
   where c.user_id = new.user_id;

  update public.upo_online_profiles
     set verified_total_power = least(calculated_power, 100000000)::integer,
         verified_card_count = least(calculated_count, 100000)::integer,
         verified_inventory_updated_at = now(),
         updated_at = now()
   where user_id = new.user_id;

  return new;
end;
$$;

revoke all on function public.upo_initialize_online_profile_power() from public, anon, authenticated;

drop trigger if exists upo_online_profile_initialize_power on public.upo_online_profiles;
create trigger upo_online_profile_initialize_power
after insert on public.upo_online_profiles
for each row execute function public.upo_initialize_online_profile_power();


drop trigger if exists upo_online_cards_recalculate_profile on public.upo_online_cards;
create trigger upo_online_cards_recalculate_profile
after insert or update or delete on public.upo_online_cards
for each row execute function public.upo_recalculate_online_profile_power();

-- Initialize the separate verified aggregates without overwriting the legacy
-- reported leaderboard fields. Full POWER cutover waits until pack openings and
-- every other card-acquisition path are server-owned.
update public.upo_online_profiles p
set verified_total_power = coalesce((
      select sum(c.power) from public.upo_online_cards c where c.user_id = p.user_id
    ), 0)::integer,
    verified_card_count = coalesce((
      select count(*) from public.upo_online_cards c where c.user_id = p.user_id
    ), 0)::integer,
    verified_inventory_updated_at = now();

commit;
