-- UPO Card Creator V1
-- Additive schema only: does not alter existing player, wallet, pack, or reward tables.
create table if not exists public.upo_custom_cards (
  id uuid primary key default gen_random_uuid(),
  card_id text not null unique check (char_length(card_id) between 8 and 100),
  environment text not null check (environment in ('production','preview')),
  name text not null check (char_length(name) between 1 and 80),
  emoji text not null check (char_length(emoji) between 1 and 12),
  rarity text not null check (rarity in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')),
  power integer not null check (power between 0 and 600),
  drop_weight numeric not null default 1 check (drop_weight >= 0.01 and drop_weight <= 1000),
  description text not null default '' check (char_length(description) <= 500),
  pack_keys text[] not null default '{}',
  include_in_catalog boolean not null default true,
  include_in_pack boolean not null default false,
  is_published boolean not null default false,
  revision integer not null default 1 check (revision > 0),
  created_by uuid references auth.users(id),
  updated_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (not include_in_pack or cardinality(pack_keys) > 0),
  check (pack_keys <@ array['pokemon','football','meme','basketball','anime_heroes','supercar']::text[])
);
alter table public.upo_custom_cards add column if not exists drop_weight numeric not null default 1 check (drop_weight >= 0.01 and drop_weight <= 1000);
create index if not exists upo_custom_cards_active_idx
  on public.upo_custom_cards(environment, is_published, include_in_pack);
alter table public.upo_custom_cards enable row level security;
revoke all on table public.upo_custom_cards from anon, authenticated;
grant select, insert, update, delete on table public.upo_custom_cards to service_role;

-- Recalculate the authoritative Online inventory summary after Admin grants a card.
create or replace function public.upo_refresh_online_profile(p_user_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'Player id is required';
  end if;
  insert into public.upo_online_profiles (
    user_id, verified_card_count, verified_total_power,
    verified_inventory_updated_at, updated_at
  )
  select p_user_id, count(*)::integer, coalesce(sum(power),0)::integer, now(), now()
    from public.upo_online_cards
   where user_id = p_user_id
  on conflict (user_id) do update
    set verified_card_count = excluded.verified_card_count,
        verified_total_power = excluded.verified_total_power,
        verified_inventory_updated_at = excluded.verified_inventory_updated_at,
        updated_at = excluded.updated_at;
end;
$$;
revoke all on function public.upo_refresh_online_profile(uuid) from public, anon, authenticated;
grant execute on function public.upo_refresh_online_profile(uuid) to service_role;

-- Update already-owned instances in one database statement when Admin chooses that policy.
-- Existing instance IDs, pack identity, variants, stars, and other per-instance fields are preserved.
create or replace function public.upo_update_custom_card_instances(
  p_card_id text,
  p_card_data jsonb,
  p_rarity text,
  p_power integer
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  affected integer := 0;
  affected_users uuid[];
begin
  if p_card_id is null or p_card_data is null or
     p_rarity not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited') or
     p_power < 0 or p_power > 600 then
    raise exception 'Invalid custom card update';
  end if;
  with updated as (
    update public.upo_online_cards
       set rarity = p_rarity,
           power = p_power,
           base_power = p_power,
           card_data = coalesce(card_data, '{}'::jsonb) || p_card_data,
           updated_at = now()
     where card_id = p_card_id
     returning user_id
  )
  select count(*), coalesce(array_agg(distinct user_id), '{}'::uuid[])
    into affected, affected_users
    from updated;
  if cardinality(affected_users) > 0 then
    insert into public.upo_online_profiles (
      user_id, verified_card_count, verified_total_power,
      verified_inventory_updated_at, updated_at
    )
    select user_id, count(*)::integer, coalesce(sum(power),0)::integer, now(), now()
      from public.upo_online_cards
     where user_id = any(affected_users)
     group by user_id
    on conflict (user_id) do update
      set verified_card_count = excluded.verified_card_count,
          verified_total_power = excluded.verified_total_power,
          verified_inventory_updated_at = excluded.verified_inventory_updated_at,
          updated_at = excluded.updated_at;
  end if;
  return affected;
end;
$$;
revoke all on function public.upo_update_custom_card_instances(text,jsonb,text,integer) from public, anon, authenticated;
grant execute on function public.upo_update_custom_card_instances(text,jsonb,text,integer) to service_role;
