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
create index if not exists upo_custom_cards_active_idx
  on public.upo_custom_cards(environment, is_published, include_in_pack);
alter table public.upo_custom_cards enable row level security;
revoke all on table public.upo_custom_cards from anon, authenticated;
grant select, insert, update, delete on table public.upo_custom_cards to service_role;
