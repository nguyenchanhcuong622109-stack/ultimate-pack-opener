-- UPO Online Server-Authoritative Pack Opening V1
-- Apply only after upo_online_inventory_v1.sql and the base UPO player/wallet schema.
-- This migration adds an isolated Online pity state and an atomic pack transaction.
-- It does not modify the browser save, local wallet, Admin rewards, or offline pack code.

begin;

create table if not exists public.upo_online_pack_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  pity_legendary integer not null default 0 check (pity_legendary between 0 and 19),
  pity_mythic integer not null default 0 check (pity_mythic between 0 and 99),
  updated_at timestamptz not null default now()
);

alter table public.upo_online_pack_state enable row level security;
revoke all on public.upo_online_pack_state from public, anon, authenticated;
grant select, insert, update, delete on public.upo_online_pack_state to service_role;

create table if not exists public.upo_online_pack_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  idempotency_key uuid not null,
  pack_key text not null check (pack_key in ('pokemon','football','meme','basketball','anime_heroes','supercar')),
  is_premium boolean not null default false,
  pack_count smallint not null check (pack_count in (1,5,10)),
  used_premium_ticket boolean not null default false,
  coins_spent bigint not null check (coins_spent >= 0),
  premium_tickets_spent integer not null check (premium_tickets_spent in (0,1)),
  request_fingerprint jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists upo_online_pack_transactions_user_created_idx
  on public.upo_online_pack_transactions (user_id, created_at desc);

alter table public.upo_online_pack_transactions enable row level security;
revoke all on public.upo_online_pack_transactions from public, anon, authenticated;
grant select, insert, update, delete on public.upo_online_pack_transactions to service_role;

create or replace function public.upo_online_open_packs(
  p_user_id uuid,
  p_idempotency_key uuid,
  p_pack_key text,
  p_is_premium boolean,
  p_pack_count integer,
  p_use_premium_ticket boolean,
  p_expected_pity_legendary integer,
  p_expected_pity_mythic integer,
  p_pity_legendary_after integer,
  p_pity_mythic_after integer,
  p_cards jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_existing public.upo_online_pack_transactions%rowtype;
  v_wallet public.wallets%rowtype;
  v_state public.upo_online_pack_state%rowtype;
  v_price bigint;
  v_discount numeric := 0;
  v_cost bigint := 0;
  v_ticket_cost integer := 0;
  v_fingerprint jsonb;
  v_items jsonb;
  v_result jsonb;
  v_card_count integer;
begin
  if p_user_id is null or p_idempotency_key is null then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if p_pack_key is null
     or p_pack_key not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
     or p_pack_count is null
     or p_pack_count not in (1,5,10)
     or p_is_premium is null
     or p_use_premium_ticket is null
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_pack_request');
  end if;

  if p_use_premium_ticket and (not p_is_premium or p_pack_count <> 1) then
    return jsonb_build_object('ok', false, 'error', 'invalid_ticket_request');
  end if;

  if p_expected_pity_legendary is null or p_expected_pity_legendary not between 0 and 19
     or p_expected_pity_mythic is null or p_expected_pity_mythic not between 0 and 99
     or p_pity_legendary_after is null or p_pity_legendary_after not between 0 and 19
     or p_pity_mythic_after is null or p_pity_mythic_after not between 0 and 99
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_pity_state');
  end if;

  if p_cards is null or jsonb_typeof(p_cards) <> 'array' then
    return jsonb_build_object('ok', false, 'error', 'invalid_card_results');
  end if;

  v_card_count := jsonb_array_length(p_cards);
  if v_card_count <> p_pack_count * 10 then
    return jsonb_build_object('ok', false, 'error', 'invalid_card_count');
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_cards) as entry(card)
    where jsonb_typeof(entry.card) <> 'object'
       or coalesce(entry.card->>'card_instance_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}
       or coalesce(entry.card->>'card_id', '') !~ '^[A-Z]{3}-[0-9]{3}$'
       or entry.card->>'pack_key' <> p_pack_key
       or coalesce(entry.card->>'rarity', '') not in
          ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(entry.card->>'variant', '') not in ('Normal','Foil','Holographic','Animated','Aurora','Glitch')
       or coalesce(entry.card->>'base_power', '') !~ '^[0-9]{1,3}$'
       or coalesce(entry.card->>'power', '') !~ '^[0-9]{1,3}$'
       or (entry.card->>'base_power')::integer not between 0 and 600
       or (entry.card->>'power')::integer not between 0 and 600
       or coalesce(entry.card->>'star_level', '') <> '1'
       or coalesce(entry.card->>'obtained_via', '') <> 'pack'
       or coalesce(jsonb_typeof(entry.card->'card_data'), 'null') <> 'object'
       or coalesce(entry.card->'card_data'->>'id', '') <> entry.card->>'card_instance_id'
       or coalesce(entry.card->'card_data'->>'cardId', '') <> entry.card->>'card_id'
       or coalesce(entry.card->'card_data'->>'packKey', '') <> p_pack_key
       or coalesce(entry.card->'card_data'->>'rarity', '') <> entry.card->>'rarity'
       or coalesce(entry.card->'card_data'->>'variant', '') <> entry.card->>'variant'
       or coalesce(entry.card->'card_data'->>'basePower', '') <> entry.card->>'base_power'
       or coalesce(entry.card->'card_data'->>'power', '') <> entry.card->>'power'
  ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_card_results');
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_cards) as entry(card)
    group by entry.card->>'card_instance_id'
    having count(*) > 1
  ) then
    return jsonb_build_object('ok', false, 'error', 'duplicate_card_instance');
  end if;

  v_price := case p_pack_key
    when 'pokemon' then 100
    when 'football' then 150
    when 'meme' then 75
    when 'basketball' then 125
    when 'anime_heroes' then 188
    when 'supercar' then 188
    else null
  end;

  if p_is_premium then
    if p_pack_count = 5 then v_discount := 0.04;
    elsif p_pack_count = 10 then v_discount := 0.08;
    end if;
    v_price := v_price * 2;
  end if;

  if p_use_premium_ticket then
    v_ticket_cost := 1;
    v_cost := 0;
  else
    v_cost := floor(v_price * p_pack_count * (1 - v_discount));
  end if;

  v_fingerprint := jsonb_build_object(
    'pack_key', p_pack_key,
    'is_premium', p_is_premium,
    'pack_count', p_pack_count,
    'use_premium_ticket', p_use_premium_ticket
  );

  select * into v_existing
  from public.upo_online_pack_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_fingerprint = v_fingerprint then
      return v_existing.result;
    end if;
    return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
  end if;

  insert into public.players (id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  insert into public.upo_online_pack_state (user_id)
  values (p_user_id)
  on conflict (user_id) do nothing;

  select * into v_wallet
  from public.wallets
  where player_id = p_user_id
  for update;

  select * into v_state
  from public.upo_online_pack_state
  where user_id = p_user_id
  for update;

  -- Recheck after the per-user wallet lock so concurrent retries with the same
  -- idempotency key return the first committed opening instead of charging twice.
  select * into v_existing
  from public.upo_online_pack_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_fingerprint = v_fingerprint then
      return v_existing.result;
    end if;
    return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
  end if;

  if v_state.pity_legendary <> p_expected_pity_legendary
     or v_state.pity_mythic <> p_expected_pity_mythic
  then
    return jsonb_build_object('ok', false, 'error', 'pity_state_changed');
  end if;

  if p_use_premium_ticket then
    if coalesce(v_wallet.premium_tickets, 0) < 1 then
      return jsonb_build_object('ok', false, 'error', 'insufficient_premium_tickets');
    end if;
  elsif coalesce(v_wallet.coins, 0) < v_cost then
    return jsonb_build_object('ok', false, 'error', 'insufficient_coins', 'coins_required', v_cost);
  end if;

  update public.wallets
  set coins = greatest(0, coalesce(coins, 0) - v_cost),
      premium_tickets = greatest(0, coalesce(premium_tickets, 0) - v_ticket_cost),
      updated_at = now()
  where player_id = p_user_id
  returning * into v_wallet;

  insert into public.upo_online_cards (
    card_instance_id, user_id, card_id, pack_key, rarity, variant,
    base_power, power, star_level, obtained_via, source_reference,
    acquired_at, updated_at, card_data
  )
  select
    (entry.card->>'card_instance_id')::uuid,
    p_user_id,
    entry.card->>'card_id',
    p_pack_key,
    entry.card->>'rarity',
    entry.card->>'variant',
    (entry.card->>'base_power')::integer,
    (entry.card->>'power')::integer,
    1,
    'pack',
    'pack:' || p_idempotency_key::text || ':' || entry.ordinality::text,
    now(),
    now(),
    entry.card->'card_data'
  from jsonb_array_elements(p_cards) with ordinality as entry(card, ordinality);

  update public.upo_online_pack_state
  set pity_legendary = p_pity_legendary_after,
      pity_mythic = p_pity_mythic_after,
      updated_at = now()
  where user_id = p_user_id
  returning * into v_state;

  select coalesce(jsonb_agg(entry.card->'card_data' order by entry.ordinality), '[]'::jsonb)
  into v_items
  from jsonb_array_elements(p_cards) with ordinality as entry(card, ordinality);

  v_result := jsonb_build_object(
    'ok', true,
    'pack_key', p_pack_key,
    'premium', p_is_premium,
    'pack_count', p_pack_count,
    'card_count', v_card_count,
    'coins_spent', v_cost,
    'premium_tickets_spent', v_ticket_cost,
    'wallet', jsonb_build_object(
      'coins', v_wallet.coins,
      'diamonds', v_wallet.diamonds,
      'premium_tickets', v_wallet.premium_tickets,
      'updated_at', v_wallet.updated_at
    ),
    'pity', jsonb_build_object(
      'legendary', v_state.pity_legendary,
      'mythic', v_state.pity_mythic
    ),
    'items', v_items
  );

  insert into public.upo_online_pack_transactions (
    user_id, idempotency_key, pack_key, is_premium, pack_count,
    used_premium_ticket, coins_spent, premium_tickets_spent,
    request_fingerprint, result
  ) values (
    p_user_id, p_idempotency_key, p_pack_key, p_is_premium, p_pack_count,
    p_use_premium_ticket, v_cost, v_ticket_cost, v_fingerprint, v_result
  );

  return v_result;
end;
$$;

revoke all on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) from public, anon, authenticated;
grant execute on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) to service_role;

commit;

       or coalesce(entry.card->>'card_id', '') !~ '^[A-Z]{3}-[0-9]{3}$'
       or entry.card->>'pack_key' <> p_pack_key
       or coalesce(entry.card->>'rarity', '') not in
          ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(entry.card->>'variant', '') not in ('Normal','Foil','Holographic','Animated','Aurora','Glitch')
       or coalesce(entry.card->>'base_power', '') !~ '^[0-9]{1,3}$'
       or coalesce(entry.card->>'power', '') !~ '^[0-9]{1,3}$'
       or (entry.card->>'base_power')::integer not between 0 and 600
       or (entry.card->>'power')::integer not between 0 and 600
       or coalesce(entry.card->>'star_level', '') <> '1'
       or coalesce(entry.card->>'obtained_via', '') <> 'pack'
       or jsonb_typeof(entry.card->'card_data') <> 'object'
       or entry.card->'card_data'->>'id' <> entry.card->>'card_instance_id'
       or entry.card->'card_data'->>'cardId' <> entry.card->>'card_id'
       or entry.card->'card_data'->>'packKey' <> p_pack_key
       or entry.card->'card_data'->>'rarity' <> entry.card->>'rarity'
       or entry.card->'card_data'->>'variant' <> entry.card->>'variant'
       or entry.card->'card_data'->>'basePower' <> entry.card->>'base_power'
       or entry.card->'card_data'->>'power' <> entry.card->>'power'
  ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_card_results');
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_cards) as entry(card)
    group by entry.card->>'card_instance_id'
    having count(*) > 1
  ) then
    return jsonb_build_object('ok', false, 'error', 'duplicate_card_instance');
  end if;

  v_price := case p_pack_key
    when 'pokemon' then 100
    when 'football' then 150
    when 'meme' then 75
    when 'basketball' then 125
    when 'anime_heroes' then 188
    when 'supercar' then 188
    else null
  end;

  if p_is_premium then
    if p_pack_count = 5 then v_discount := 0.04;
    elsif p_pack_count = 10 then v_discount := 0.08;
    end if;
    v_price := v_price * 2;
  end if;

  if p_use_premium_ticket then
    v_ticket_cost := 1;
    v_cost := 0;
  else
    v_cost := floor(v_price * p_pack_count * (1 - v_discount));
  end if;

  v_fingerprint := jsonb_build_object(
    'pack_key', p_pack_key,
    'is_premium', p_is_premium,
    'pack_count', p_pack_count,
    'use_premium_ticket', p_use_premium_ticket
  );

  select * into v_existing
  from public.upo_online_pack_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_fingerprint = v_fingerprint then
      return v_existing.result;
    end if;
    return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
  end if;

  insert into public.players (id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  insert into public.upo_online_pack_state (user_id)
  values (p_user_id)
  on conflict (user_id) do nothing;

  select * into v_wallet
  from public.wallets
  where player_id = p_user_id
  for update;

  select * into v_state
  from public.upo_online_pack_state
  where user_id = p_user_id
  for update;

  -- Recheck after the per-user wallet lock so concurrent retries with the same
  -- idempotency key return the first committed opening instead of charging twice.
  select * into v_existing
  from public.upo_online_pack_transactions
  where user_id = p_user_id and idempotency_key = p_idempotency_key;

  if found then
    if v_existing.request_fingerprint = v_fingerprint then
      return v_existing.result;
    end if;
    return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
  end if;

  if v_state.pity_legendary <> p_expected_pity_legendary
     or v_state.pity_mythic <> p_expected_pity_mythic
  then
    return jsonb_build_object('ok', false, 'error', 'pity_state_changed');
  end if;

  if p_use_premium_ticket then
    if coalesce(v_wallet.premium_tickets, 0) < 1 then
      return jsonb_build_object('ok', false, 'error', 'insufficient_premium_tickets');
    end if;
  elsif coalesce(v_wallet.coins, 0) < v_cost then
    return jsonb_build_object('ok', false, 'error', 'insufficient_coins', 'coins_required', v_cost);
  end if;

  update public.wallets
  set coins = coins - v_cost,
      premium_tickets = premium_tickets - v_ticket_cost,
      updated_at = now()
  where player_id = p_user_id
  returning * into v_wallet;

  insert into public.upo_online_cards (
    card_instance_id, user_id, card_id, pack_key, rarity, variant,
    base_power, power, star_level, obtained_via, source_reference,
    acquired_at, updated_at, card_data
  )
  select
    (entry.card->>'card_instance_id')::uuid,
    p_user_id,
    entry.card->>'card_id',
    p_pack_key,
    entry.card->>'rarity',
    entry.card->>'variant',
    (entry.card->>'base_power')::integer,
    (entry.card->>'power')::integer,
    1,
    'pack',
    'pack:' || p_idempotency_key::text || ':' || entry.ordinality::text,
    now(),
    now(),
    entry.card->'card_data'
  from jsonb_array_elements(p_cards) with ordinality as entry(card, ordinality);

  update public.upo_online_pack_state
  set pity_legendary = p_pity_legendary_after,
      pity_mythic = p_pity_mythic_after,
      updated_at = now()
  where user_id = p_user_id
  returning * into v_state;

  select coalesce(jsonb_agg(entry.card->'card_data' order by entry.ordinality), '[]'::jsonb)
  into v_items
  from jsonb_array_elements(p_cards) with ordinality as entry(card, ordinality);

  v_result := jsonb_build_object(
    'ok', true,
    'pack_key', p_pack_key,
    'premium', p_is_premium,
    'pack_count', p_pack_count,
    'card_count', v_card_count,
    'coins_spent', v_cost,
    'premium_tickets_spent', v_ticket_cost,
    'wallet', jsonb_build_object(
      'coins', v_wallet.coins,
      'diamonds', v_wallet.diamonds,
      'premium_tickets', v_wallet.premium_tickets,
      'updated_at', v_wallet.updated_at
    ),
    'pity', jsonb_build_object(
      'legendary', v_state.pity_legendary,
      'mythic', v_state.pity_mythic
    ),
    'items', v_items
  );

  insert into public.upo_online_pack_transactions (
    user_id, idempotency_key, pack_key, is_premium, pack_count,
    used_premium_ticket, coins_spent, premium_tickets_spent,
    request_fingerprint, result
  ) values (
    p_user_id, p_idempotency_key, p_pack_key, p_is_premium, p_pack_count,
    p_use_premium_ticket, v_cost, v_ticket_cost, v_fingerprint, v_result
  );

  return v_result;
end;
$$;

revoke all on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) from public, anon, authenticated;
grant execute on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) to service_role;

commit;
