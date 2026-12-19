-- UPO Online Economy V1
-- Prerequisite: upo_online_inventory_v1.sql has been reviewed and applied.
-- This is an additive Online-only economy. It never reads or overwrites localStorage saves.
-- Only the trusted Render server may execute the pack-opening RPC.

begin;

alter table public.upo_online_cards
  add column if not exists card_data jsonb not null default '{}'::jsonb;

create table if not exists public.upo_online_progress (
  user_id uuid primary key references auth.users(id) on delete cascade,
  pity_legend smallint not null default 0 check (pity_legend between 0 and 19),
  pity_mythic smallint not null default 0 check (pity_mythic between 0 and 99),
  opened_packs integer not null default 0 check (opened_packs >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.upo_online_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  idempotency_key uuid not null,
  transaction_type text not null check (transaction_type = 'pack_open'),
  pack_key text not null check (pack_key in ('pokemon','football','meme','basketball','anime_heroes','supercar')),
  is_premium boolean not null default false,
  quantity smallint not null check (quantity in (1,5,10)),
  coins_spent bigint not null check (coins_spent >= 0),
  cards jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists upo_online_transactions_user_created_idx
  on public.upo_online_transactions (user_id, created_at desc);

alter table public.upo_online_progress enable row level security;
alter table public.upo_online_transactions enable row level security;
revoke all on public.upo_online_progress from anon, authenticated;
revoke all on public.upo_online_transactions from anon, authenticated;
grant select, insert, update, delete on public.upo_online_progress to service_role;
grant select, insert, update, delete on public.upo_online_transactions to service_role;

create or replace function public.upo_online_open_pack(
  p_user_id uuid,
  p_idempotency_key uuid,
  p_pack_key text,
  p_premium boolean,
  p_quantity integer,
  p_coin_cost bigint,
  p_expected_pity_legend integer,
  p_expected_pity_mythic integer,
  p_next_pity_legend integer,
  p_next_pity_mythic integer,
  p_cards jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_existing public.upo_online_transactions%rowtype;
  v_progress public.upo_online_progress%rowtype;
  v_wallet public.wallets%rowtype;
  v_base_cost bigint;
  v_expected_cost bigint;
  v_card jsonb;
  v_index integer := 0;
  v_base_power integer;
  v_power integer;
  v_star integer;
  v_rarity text;
  v_variant text;
  v_result jsonb;
begin
  if p_user_id is null or p_idempotency_key is null then
    raise exception 'Missing player or idempotency key' using errcode = '22023';
  end if;

  if p_pack_key is null
     or p_pack_key not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
     or p_premium is null
     or p_quantity is null
     or p_quantity not in (1,5,10)
  then
    raise exception 'Invalid pack request' using errcode = '22023';
  end if;

  v_base_cost := case p_pack_key
    when 'pokemon' then 100
    when 'football' then 150
    when 'meme' then 75
    when 'basketball' then 125
    when 'anime_heroes' then 188
    when 'supercar' then 188
  end;
  v_expected_cost := v_base_cost * (case when p_premium then 2 else 1 end) * p_quantity;

  if p_coin_cost is distinct from v_expected_cost then
    raise exception 'Pack price mismatch' using errcode = '22023';
  end if;

  if p_cards is null
     or jsonb_typeof(p_cards) <> 'array'
     or jsonb_array_length(p_cards) <> p_quantity * 10
     or p_expected_pity_legend is null or p_expected_pity_legend not between 0 and 19
     or p_expected_pity_mythic is null or p_expected_pity_mythic not between 0 and 99
     or p_next_pity_legend is null or p_next_pity_legend not between 0 and 19
     or p_next_pity_mythic is null or p_next_pity_mythic not between 0 and 99
  then
    raise exception 'Invalid pack contents or pity state' using errcode = '22023';
  end if;

  -- Fast idempotency check. A second check is performed after locking progress below.
  select * into v_existing
    from public.upo_online_transactions
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.pack_key <> p_pack_key
       or v_existing.is_premium <> p_premium
       or v_existing.quantity <> p_quantity
       or v_existing.coins_spent <> p_coin_cost
    then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return v_existing.result;
  end if;

  -- The existing Admin/Gift wallet remains the Online wallet; the browser save is separate.
  insert into public.players (id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  insert into public.upo_online_progress (user_id)
  values (p_user_id)
  on conflict (user_id) do nothing;

  -- Serialize all Online pack opens for this account so pity cannot be skipped by races.
  select * into v_progress
    from public.upo_online_progress
   where user_id = p_user_id
   for update;

  select * into v_existing
    from public.upo_online_transactions
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.pack_key <> p_pack_key
       or v_existing.is_premium <> p_premium
       or v_existing.quantity <> p_quantity
       or v_existing.coins_spent <> p_coin_cost
    then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return v_existing.result;
  end if;

  if v_progress.pity_legend <> p_expected_pity_legend
     or v_progress.pity_mythic <> p_expected_pity_mythic
  then
    return jsonb_build_object('ok', false, 'error', 'pity_conflict');
  end if;

  update public.wallets
     set coins = coins - p_coin_cost,
         updated_at = now()
   where player_id = p_user_id
     and coins >= p_coin_cost
   returning * into v_wallet;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'insufficient_coins');
  end if;

  -- Validate every server-generated card before inserting any of them.
  for v_card in select value from jsonb_array_elements(p_cards) as item(value)
  loop
    v_rarity := v_card->>'rarity';
    v_variant := v_card->>'variant';
    if jsonb_typeof(v_card) <> 'object'
       or coalesce(v_card->>'cardId','') !~ '^[A-Z]{3}-[0-9]{3}$'
       or coalesce(v_card->>'packKey','') <> p_pack_key
       or coalesce(v_card->>'name','') = ''
       or coalesce(v_card->>'emoji','') = ''
       or coalesce(v_rarity,'') not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(v_variant,'') not in ('Normal','Foil','Holographic','Animated','Aurora','Glitch')
       or coalesce(v_card->>'basePower','') !~ '^[0-9]{1,3}$'
       or coalesce(v_card->>'power','') !~ '^[0-9]{1,3}$'
       or coalesce(v_card->>'starLevel','') <> '1'
    then
      raise exception 'Invalid server card payload' using errcode = '22023';
    end if;

    v_base_power := (v_card->>'basePower')::integer;
    v_power := (v_card->>'power')::integer;
    v_star := (v_card->>'starLevel')::integer;

    if v_base_power <> v_power or v_power < 10 or v_power > 600 or v_star <> 1
       or not (
         (v_rarity = 'Common' and v_power between 50 and 79) or
         (v_rarity = 'Uncommon' and v_power between 80 and 119) or
         (v_rarity = 'Rare' and v_power between 120 and 159) or
         (v_rarity = 'Epic' and v_power between 160 and 199) or
         (v_rarity = 'Legendary' and v_power between 200 and 239) or
         (v_rarity = 'Mythic' and v_power between 240 and 279) or
         (v_rarity = 'Divine' and v_power between 280 and 319) or
         (v_rarity = 'Secret' and v_power between 330 and 349) or
         (v_rarity = 'Celestival' and v_power between 350 and 374) or
         (v_rarity = 'Transcendent' and v_power between 375 and 399) or
         (v_rarity = 'Limited' and v_power = 600)
       )
    then
      raise exception 'Card POWER does not match its rarity' using errcode = '22023';
    end if;
    v_index := v_index + 1;
  end loop;

  v_index := 0;
  for v_card in select value from jsonb_array_elements(p_cards) as item(value)
  loop
    v_index := v_index + 1;
    insert into public.upo_online_cards (
      user_id, card_id, pack_key, rarity, variant, base_power, power,
      star_level, obtained_via, source_reference, acquired_at, updated_at, card_data
    ) values (
      p_user_id,
      v_card->>'cardId',
      p_pack_key,
      v_card->>'rarity',
      v_card->>'variant',
      (v_card->>'basePower')::integer,
      (v_card->>'power')::integer,
      1,
      'pack',
      p_idempotency_key::text || ':' || v_index::text,
      now(),
      now(),
      v_card
    );
  end loop;

  update public.upo_online_progress
     set pity_legend = p_next_pity_legend,
         pity_mythic = p_next_pity_mythic,
         opened_packs = opened_packs + p_quantity,
         updated_at = now()
   where user_id = p_user_id;

  v_result := jsonb_build_object(
    'ok', true,
    'transaction_id', p_idempotency_key,
    'pack_key', p_pack_key,
    'premium', p_premium,
    'quantity', p_quantity,
    'card_count', p_quantity * 10,
    'coins_spent', p_coin_cost,
    'wallet', jsonb_build_object(
      'coins', v_wallet.coins,
      'diamonds', v_wallet.diamonds,
      'premium_tickets', v_wallet.premium_tickets,
      'updated_at', v_wallet.updated_at
    ),
    'pity', jsonb_build_object(
      'legend', p_next_pity_legend,
      'mythic', p_next_pity_mythic
    ),
    'items', p_cards
  );

  insert into public.upo_online_transactions (
    user_id, idempotency_key, transaction_type, pack_key,
    is_premium, quantity, coins_spent, cards, result
  ) values (
    p_user_id, p_idempotency_key, 'pack_open', p_pack_key,
    p_premium, p_quantity, p_coin_cost, p_cards, v_result
  );

  return v_result;
end;
$$;

revoke all on function public.upo_online_open_pack(
  uuid,uuid,text,boolean,integer,bigint,integer,integer,integer,integer,jsonb
) from public, anon, authenticated;
grant execute on function public.upo_online_open_pack(
  uuid,uuid,text,boolean,integer,bigint,integer,integer,integer,integer,jsonb
) to service_role;

commit;
