-- UPO Online Evolution V1
-- Prerequisite: upo_online_inventory_v1.sql is reviewed and applied.
-- Server-only deterministic evolution for the protected Online inventory.
-- No local save, local wallet, Admin reward, or existing gameplay table is changed.

begin;

create table if not exists public.upo_online_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  idempotency_key uuid not null,
  transaction_type text not null check (transaction_type = 'evolve'),
  target_card_instance_id uuid not null,
  consumed_card_instance_ids uuid[] not null default '{}'::uuid[],
  coins_spent bigint not null check (coins_spent >= 0),
  result jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index if not exists upo_online_transactions_user_created_idx
  on public.upo_online_transactions (user_id, created_at desc);

alter table public.upo_online_transactions enable row level security;
revoke all on public.upo_online_transactions from anon, authenticated;
grant select, insert, update, delete on public.upo_online_transactions to service_role;

create or replace function public.upo_online_evolve_card(
  p_user_id uuid,
  p_idempotency_key uuid,
  p_card_instance_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_existing public.upo_online_transactions%rowtype;
  v_target public.upo_online_cards%rowtype;
  v_wallet public.wallets%rowtype;
  v_profile public.upo_online_profiles%rowtype;
  v_duplicate_ids uuid[];
  v_need integer;
  v_base_cost bigint;
  v_stage_multiplier numeric;
  v_cost bigint;
  v_new_power integer;
  v_result jsonb;
begin
  if p_user_id is null or p_idempotency_key is null or p_card_instance_id is null then
    raise exception 'Missing evolution request fields' using errcode = '22023';
  end if;

  select * into v_existing
    from public.upo_online_transactions
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.target_card_instance_id <> p_card_instance_id then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return v_existing.result;
  end if;

  select * into v_target
    from public.upo_online_cards
   where card_instance_id = p_card_instance_id
     and user_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'card_not_found');
  end if;

  -- Serialize evolutions of the same card identity so duplicate cards cannot be
  -- consumed by two concurrent requests for different target instances.
  perform pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || ':' || v_target.card_id || ':' || v_target.rarity, 0)
  );

  select * into v_existing
    from public.upo_online_transactions
   where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.target_card_instance_id <> p_card_instance_id then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return v_existing.result;
  end if;

  select * into v_target
    from public.upo_online_cards
   where card_instance_id = p_card_instance_id
     and user_id = p_user_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'card_not_found');
  end if;

  if coalesce(v_target.card_data->>'fav','false') = 'true'
     or coalesce(v_target.card_data->>'favorite','false') = 'true' then
    return jsonb_build_object('ok', false, 'error', 'card_locked');
  end if;
  if v_target.rarity = 'Boss' then
    return jsonb_build_object('ok', false, 'error', 'boss_not_evolvable');
  end if;
  if v_target.star_level >= 10 then
    return jsonb_build_object('ok', false, 'error', 'max_evolution');
  end if;

  v_base_cost := case v_target.rarity
    when 'Common' then 500
    when 'Uncommon' then 800
    when 'Rare' then 1200
    when 'Epic' then 2000
    when 'Legendary' then 3500
    when 'Mythic' then 6000
    when 'Divine' then 10000
    when 'Secret' then 16000
    when 'Celestival' then 24000
    when 'Transcendent' then 35000
    when 'Limited' then 20000
    else null
  end;

  if v_base_cost is null then
    return jsonb_build_object('ok', false, 'error', 'unsupported_rarity');
  end if;

  v_stage_multiplier := (
    array[0::numeric,1,1.5,2.25,3,4,5.25,6.75,8.5,10.5]
  )[v_target.star_level + 1];
  v_need := (
    array[0,1,1,2,3,4,5,6,7,8]
  )[v_target.star_level + 1];
  v_cost := floor(v_base_cost * v_stage_multiplier)::bigint;

  select coalesce(array_agg(matches.card_instance_id), array[]::uuid[])
    into v_duplicate_ids
    from (
      select card_instance_id
        from public.upo_online_cards
       where user_id = p_user_id
         and card_id = v_target.card_id
         and rarity = v_target.rarity
         and card_instance_id <> v_target.card_instance_id
         and coalesce(card_data->>'fav','false') <> 'true'
         and coalesce(card_data->>'favorite','false') <> 'true'
       order by case variant
         when 'Normal' then 0 when 'Foil' then 1 when 'Holographic' then 2
         when 'Aurora' then 3 when 'Glitch' then 4 when 'Animated' then 5
         else 6 end,
         acquired_at asc, card_instance_id asc
       limit v_need
       for update
    ) as matches;

  if cardinality(v_duplicate_ids) < v_need then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_duplicates',
      'required', v_need,
      'available', cardinality(v_duplicate_ids)
    );
  end if;

  insert into public.players (id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  update public.wallets
     set coins = coins - v_cost,
         updated_at = now()
   where player_id = p_user_id
     and coins >= v_cost
   returning * into v_wallet;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_coins',
      'coins_required', v_cost
    );
  end if;

  delete from public.upo_online_cards
   where user_id = p_user_id
     and card_instance_id = any(v_duplicate_ids);

  v_new_power := case
    when v_target.rarity = 'Limited' then 600
    else least(
      600,
      round(greatest(10, least(600, v_target.base_power)) *
        (1 + 0.05 * v_target.star_level)
      )::integer
    )
  end;

  update public.upo_online_cards
     set star_level = v_target.star_level + 1,
         power = v_new_power,
         updated_at = now()
   where card_instance_id = p_card_instance_id
     and user_id = p_user_id
   returning * into v_target;

  select * into v_profile
    from public.upo_online_profiles
   where user_id = p_user_id;

  v_result := jsonb_build_object(
    'ok', true,
    'transaction_id', p_idempotency_key,
    'card_instance_id', v_target.card_instance_id,
    'card_id', v_target.card_id,
    'rarity', v_target.rarity,
    'star_level', v_target.star_level,
    'power', v_target.power,
    'total_power', coalesce(v_profile.verified_total_power, 0),
    'card_count', coalesce(v_profile.verified_card_count, 0),
    'consumed_card_instance_ids', to_jsonb(v_duplicate_ids),
    'duplicates_consumed', cardinality(v_duplicate_ids),
    'coins_spent', v_cost,
    'wallet', jsonb_build_object(
      'coins', v_wallet.coins,
      'diamonds', v_wallet.diamonds,
      'premium_tickets', v_wallet.premium_tickets,
      'updated_at', v_wallet.updated_at
    )
  );

  insert into public.upo_online_transactions (
    user_id, idempotency_key, transaction_type,
    target_card_instance_id, consumed_card_instance_ids,
    coins_spent, result
  ) values (
    p_user_id, p_idempotency_key, 'evolve',
    p_card_instance_id, v_duplicate_ids, v_cost, v_result
  );

  return v_result;
end;
$$;

revoke all on function public.upo_online_evolve_card(uuid,uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.upo_online_evolve_card(uuid,uuid,uuid)
  to service_role;

commit;
