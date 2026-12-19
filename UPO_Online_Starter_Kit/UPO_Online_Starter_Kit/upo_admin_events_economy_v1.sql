-- UPO Admin Events & Online Economy V1
-- Additive migration. Production retains its existing prices until an authorized
-- Production Admin changes the production-scoped row. Preview uses a separate row.

begin;

create table if not exists public.upo_server_events (
  id uuid primary key default gen_random_uuid(),
  environment text not null check (environment in ('production','preview')),
  title text not null check (char_length(title) between 1 and 100),
  body text not null default '' check (char_length(body) <= 2000),
  event_type text not null default 'general' check (char_length(event_type) between 1 and 40),
  theme_key text not null default 'general' check (char_length(theme_key) between 1 and 40),
  banner_emoji text not null default '🎉' check (char_length(banner_emoji) between 1 and 12),
  rewards jsonb not null default '{"coins":0,"diamonds":0,"premium_tickets":0}'::jsonb,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  is_published boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (jsonb_typeof(rewards) = 'object')
);

create index if not exists upo_server_events_environment_schedule_idx
  on public.upo_server_events(environment, is_published, starts_at, ends_at);

create table if not exists public.upo_server_event_claims (
  event_id uuid not null references public.upo_server_events(id) on delete cascade,
  player_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key(event_id, player_id)
);

create index if not exists upo_server_event_claims_player_idx
  on public.upo_server_event_claims(player_id, created_at desc);

alter table public.upo_server_events enable row level security;
alter table public.upo_server_event_claims enable row level security;
revoke all on table public.upo_server_events, public.upo_server_event_claims from anon, authenticated;
grant select, insert, update, delete on table public.upo_server_events, public.upo_server_event_claims to service_role;

create table if not exists public.upo_economy_settings (
  environment text primary key check (environment in ('production','preview')),
  revision bigint not null default 1 check (revision > 0),
  pack_prices jsonb not null,
  premium_multiplier numeric(6,3) not null default 2 check (premium_multiplier between 1 and 5),
  premium_discount_5 numeric(6,4) not null default 0.04 check (premium_discount_5 between 0 and 0.5),
  premium_discount_10 numeric(6,4) not null default 0.08 check (premium_discount_10 between 0 and 0.5),
  standard_weights jsonb not null,
  premium_weights jsonb not null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(pack_prices) = 'object'),
  check (jsonb_typeof(standard_weights) = 'object'),
  check (jsonb_typeof(premium_weights) = 'object')
);

alter table public.upo_economy_settings enable row level security;
revoke all on table public.upo_economy_settings from anon, authenticated;
grant select, insert, update, delete on table public.upo_economy_settings to service_role;

insert into public.upo_economy_settings(
  environment, revision, pack_prices, premium_multiplier,
  premium_discount_5, premium_discount_10, standard_weights, premium_weights
) values
(
  'production', 1,
  '{"pokemon":100,"football":150,"meme":75,"basketball":125,"anime_heroes":188,"supercar":188}'::jsonb,
  2, 0.04, 0.08,
  '{"Common":35,"Uncommon":23,"Rare":20,"Epic":12,"Legendary":6,"Mythic":2.5,"Divine":0.9,"Secret":0.45,"Celestival":0.12,"Transcendent":0.025,"Limited":0.005}'::jsonb,
  '{"Common":34,"Uncommon":24,"Rare":18.5,"Epic":11.5,"Legendary":7,"Mythic":3,"Divine":1.2,"Secret":0.55,"Celestival":0.18,"Transcendent":0.05,"Limited":0.02}'::jsonb
),
(
  'preview', 1,
  '{"pokemon":100,"football":150,"meme":75,"basketball":125,"anime_heroes":188,"supercar":188}'::jsonb,
  2, 0.04, 0.08,
  '{"Common":35,"Uncommon":23,"Rare":20,"Epic":12,"Legendary":6,"Mythic":2.5,"Divine":0.9,"Secret":0.45,"Celestival":0.12,"Transcendent":0.025,"Limited":0.005}'::jsonb,
  '{"Common":34,"Uncommon":24,"Rare":18.5,"Epic":11.5,"Legendary":7,"Mythic":3,"Divine":1.2,"Secret":0.55,"Celestival":0.18,"Transcendent":0.05,"Limited":0.02}'::jsonb
)
on conflict (environment) do nothing;

create or replace function public.claim_server_event_v1(
  p_user_id uuid,
  p_event_id uuid,
  p_environment text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event public.upo_server_events%rowtype;
  v_claim_id uuid;
  v_coins bigint := 0;
  v_diamonds bigint := 0;
  v_tickets integer := 0;
  v_card jsonb;
  v_power integer;
  v_card_data jsonb;
begin
  if p_user_id is null or p_user_id <> auth.uid() then
    -- Server service_role runs without an end-user JWT; server authenticates the
    -- bearer token before calling. Prevent accidental authenticated client calls.
    if current_user <> 'service_role' then
      raise exception 'User identity mismatch' using errcode = '28000';
    end if;
  end if;
  if p_environment not in ('production','preview') then
    return jsonb_build_object('ok', false, 'error', 'invalid_environment');
  end if;

  select * into v_event
  from public.upo_server_events
  where id = p_event_id
    and environment = p_environment
    and is_published = true
    and starts_at <= now()
    and ends_at > now()
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'event_unavailable');
  end if;

  if jsonb_typeof(v_event.rewards) <> 'object'
     or exists (
       select 1 from jsonb_object_keys(v_event.rewards) as keys(key)
       where key not in ('coins','diamonds','premium_tickets','card')
     )
     or coalesce(v_event.rewards->>'coins','0') !~ '^[0-9]{1,15}$'
     or coalesce(v_event.rewards->>'diamonds','0') !~ '^[0-9]{1,15}$'
     or coalesce(v_event.rewards->>'premium_tickets','0') !~ '^[0-9]{1,9}$'
  then
    raise exception 'Invalid event reward format' using errcode = '22023';
  end if;

  v_coins := coalesce((v_event.rewards->>'coins')::bigint, 0);
  v_diamonds := coalesce((v_event.rewards->>'diamonds')::bigint, 0);
  v_tickets := coalesce((v_event.rewards->>'premium_tickets')::integer, 0);
  v_card := v_event.rewards->'card';

  if v_card is not null and jsonb_typeof(v_card) <> 'null' then
    if jsonb_typeof(v_card) <> 'object'
       or coalesce(v_card->>'card_id','') !~ '^[A-Z]{3}-[0-9]{3}$'
       or coalesce(v_card->>'name','') = ''
       or coalesce(v_card->>'emoji','') = ''
       or coalesce(v_card->>'rarity','') not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(v_card->>'pack_key','') not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
       or coalesce(v_card->>'base_power','') !~ '^[0-9]{1,3}$'
    then
      raise exception 'Invalid selected event card' using errcode = '22023';
    end if;
    v_power := (v_card->>'base_power')::integer;
    if v_power < 10 or v_power > 600 then
      raise exception 'Event card POWER is out of range' using errcode = '22023';
    end if;
  end if;

  if v_coins = 0 and v_diamonds = 0 and v_tickets = 0
     and (v_card is null or jsonb_typeof(v_card) = 'null') then
    raise exception 'Event has no rewards' using errcode = '22023';
  end if;

  insert into public.players(id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;
  insert into public.wallets(player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  insert into public.upo_server_event_claims(event_id, player_id)
  values (p_event_id, p_user_id)
  on conflict (event_id, player_id) do nothing
  returning event_id into v_claim_id;

  if v_claim_id is null then
    return jsonb_build_object('ok', false, 'error', 'already_claimed');
  end if;

  update public.wallets
  set coins = coins + v_coins,
      diamonds = diamonds + v_diamonds,
      premium_tickets = premium_tickets + v_tickets,
      updated_at = now()
  where player_id = p_user_id;

  if v_card is not null and jsonb_typeof(v_card) <> 'null' then
    v_card_data := jsonb_build_object(
      'id', gen_random_uuid()::text,
      'cardId', v_card->>'card_id',
      'name', v_card->>'name',
      'emoji', v_card->>'emoji',
      'rarity', v_card->>'rarity',
      'pack', v_card->>'pack_name',
      'packKey', v_card->>'pack_key',
      'fav', false,
      'favorite', false,
      'power', v_power,
      'basePower', v_power,
      'starLevel', 1,
      'evolutionLevel', 1,
      'variant', 'Normal',
      'description', coalesce(v_card->>'description',''),
      'visualMotif', coalesce(v_card->>'visual_motif',''),
      'animationId', coalesce(v_card->>'animation_id',''),
      'animationScene', coalesce(v_card->>'animation_scene',''),
      'animationDurationMs', coalesce(nullif(v_card->>'animation_duration_ms','')::integer,5000)
    );

    insert into public.player_cards
      (player_id, source_type, source_id, catalog_card_id, card_data)
    values
      (p_user_id, 'server_gift', p_event_id, v_card->>'card_id', v_card_data);
  end if;

  insert into public.player_reward_receipts
    (player_id, source_type, source_id, source_label, rewards, card_data)
  values
    (p_user_id, 'server_gift', p_event_id, v_event.title, v_event.rewards, v_card_data);

  return jsonb_build_object(
    'ok', true,
    'event_id', p_event_id,
    'coins', v_coins,
    'diamonds', v_diamonds,
    'premium_tickets', v_tickets,
    'card', case when v_card is null or jsonb_typeof(v_card) = 'null'
      then null else jsonb_build_object('card_id',v_card->>'card_id','name',v_card->>'name','rarity',v_card->>'rarity') end
  );
end;
$$;

revoke all on function public.claim_server_event_v1(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.claim_server_event_v1(uuid,uuid,text) to service_role;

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
  v_price numeric;
  v_environment text := 'production';
  v_expected_economy_revision bigint;
  v_economy public.upo_economy_settings%rowtype;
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
       or coalesce(entry.card->>'card_instance_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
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

  v_environment := coalesce(p_cards -> 0 ->> 'economy_environment', 'production');
  if v_environment not in ('production','preview') then
    return jsonb_build_object('ok', false, 'error', 'invalid_economy_environment');
  end if;
  select * into v_economy
  from public.upo_economy_settings
  where environment = v_environment
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'economy_settings_unavailable');
  end if;
  if coalesce(p_cards -> 0 ->> 'economy_revision', '') !~ '^[0-9]{1,18}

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

  if v_expected_economy_revision is not null and v_expected_economy_revision <> v_economy.revision then
    return jsonb_build_object('ok', false, 'error', 'economy_settings_changed');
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

     and coalesce(p_cards -> 0 ->> 'economy_revision', '') <> '' then
    return jsonb_build_object('ok', false, 'error', 'invalid_economy_revision');
  end if;
  v_expected_economy_revision := nullif(p_cards -> 0 ->> 'economy_revision', '')::bigint;

  v_price := (v_economy.pack_prices ->> p_pack_key)::numeric;
  if v_price is null or v_price < 1 or v_price > 1000000000 then
    return jsonb_build_object('ok', false, 'error', 'invalid_economy_price');
  end if;
  if p_is_premium then
    if p_pack_count = 5 then v_discount := v_economy.premium_discount_5;
    elsif p_pack_count = 10 then v_discount := v_economy.premium_discount_10;
    end if;
    v_price := v_price * v_economy.premium_multiplier;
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

revoke all on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) from public, anon, authenticated;
grant execute on function public.upo_online_open_packs(
  uuid, uuid, text, boolean, integer, boolean, integer, integer, integer, integer, jsonb
) to service_role;

commit;
