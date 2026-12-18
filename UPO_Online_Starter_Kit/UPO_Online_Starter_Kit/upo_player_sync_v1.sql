-- UPO Player Sync V1
-- Prerequisites: the base UPO Supabase schema and upo_admin_v1.sql must exist.
-- This migration also ensures public.player_cards exists (as in Admin V2).
-- Creates durable reward receipts so clients apply server rewards only once,
-- without overwriting the existing local game save.

begin;

create table if not exists public.player_cards (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  source_type text not null check (source_type in ('server_gift', 'redeem_code')),
  source_id uuid not null,
  catalog_card_id text not null,
  card_data jsonb not null,
  claimed_at timestamptz not null default now()
);

create index if not exists player_cards_player_claimed_idx
  on public.player_cards (player_id, claimed_at desc);

alter table public.player_cards enable row level security;
revoke all on table public.player_cards from anon, authenticated;
grant select on table public.player_cards to authenticated;
grant select, insert, update, delete on table public.player_cards to service_role;

drop policy if exists "Players can read their own gifted cards"
  on public.player_cards;
create policy "Players can read their own gifted cards"
  on public.player_cards
  for select to authenticated
  using ((select auth.uid()) = player_id);

create table if not exists public.player_reward_receipts (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  source_type text not null check (source_type in ('server_gift', 'redeem_code')),
  source_id uuid not null,
  source_label text not null,
  rewards jsonb not null default '{}'::jsonb,
  card_data jsonb,
  claimed_at timestamptz not null default now(),
  unique (player_id, source_type, source_id)
);

create index if not exists player_reward_receipts_player_claimed_idx
  on public.player_reward_receipts (player_id, claimed_at asc);

alter table public.player_reward_receipts enable row level security;
revoke all on table public.player_reward_receipts from anon, authenticated;
grant select on table public.player_reward_receipts to authenticated;
grant select, insert, update, delete on table public.player_reward_receipts to service_role;

drop policy if exists "Players can read their own reward receipts"
  on public.player_reward_receipts;
create policy "Players can read their own reward receipts"
  on public.player_reward_receipts
  for select to authenticated
  using ((select auth.uid()) = player_id);

-- Backfill previous claims, including a selected card when V2 stored one.
insert into public.player_reward_receipts
  (player_id, source_type, source_id, source_label, rewards, card_data)
select
  gc.player_id, 'server_gift', gc.gift_id, g.title, g.rewards,
  (select pc.card_data from public.player_cards pc
   where pc.player_id = gc.player_id
     and pc.source_type = 'server_gift'
     and pc.source_id = gc.gift_id
   order by pc.claimed_at desc limit 1)
from public.gift_claims gc
join public.server_gifts g on g.id = gc.gift_id
on conflict (player_id, source_type, source_id) do nothing;

insert into public.player_reward_receipts
  (player_id, source_type, source_id, source_label, rewards, card_data)
select
  rc.player_id, 'redeem_code', rc.redeem_code_id, c.code, c.rewards,
  (select pc.card_data from public.player_cards pc
   where pc.player_id = rc.player_id
     and pc.source_type = 'redeem_code'
     and pc.source_id = rc.redeem_code_id
   order by pc.claimed_at desc limit 1)
from public.redeem_code_claims rc
join public.redeem_codes c on c.id = rc.redeem_code_id
on conflict (player_id, source_type, source_id) do nothing;

create or replace function public.claim_server_gift_v3(p_gift_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_gift public.server_gifts%rowtype;
  v_claim_id uuid;
  v_coins bigint := 0;
  v_diamonds bigint := 0;
  v_tickets integer := 0;
  v_card jsonb;
  v_power integer;
  v_card_data jsonb;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  select * into v_gift
  from public.server_gifts
  where id = p_gift_id
    and is_published = true
    and starts_at <= now()
    and (ends_at is null or ends_at > now())
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'gift_unavailable');
  end if;

  if jsonb_typeof(v_gift.rewards) <> 'object'
     or exists (
       select 1 from jsonb_object_keys(v_gift.rewards) as keys(key)
       where key not in ('coins', 'diamonds', 'premium_tickets', 'card')
     )
     or coalesce(v_gift.rewards->>'coins', '0') !~ '^[0-9]{1,15}$'
     or coalesce(v_gift.rewards->>'diamonds', '0') !~ '^[0-9]{1,15}$'
     or coalesce(v_gift.rewards->>'premium_tickets', '0') !~ '^[0-9]{1,9}$'
  then
    raise exception 'Invalid gift reward format' using errcode = '22023';
  end if;

  v_coins := coalesce((v_gift.rewards->>'coins')::bigint, 0);
  v_diamonds := coalesce((v_gift.rewards->>'diamonds')::bigint, 0);
  v_tickets := coalesce((v_gift.rewards->>'premium_tickets')::integer, 0);
  v_card := v_gift.rewards->'card';

  if v_card is not null and jsonb_typeof(v_card) <> 'null' then
    if jsonb_typeof(v_card) <> 'object'
       or coalesce(v_card->>'card_id', '') !~ '^[A-Z]{3}-[0-9]{3}$'
       or coalesce(v_card->>'name', '') = ''
       or coalesce(v_card->>'emoji', '') = ''
       or coalesce(v_card->>'rarity', '') not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(v_card->>'pack_key', '') not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
       or coalesce(v_card->>'base_power', '') !~ '^[0-9]{1,3}$'
    then
      raise exception 'Invalid selected card reward' using errcode = '22023';
    end if;
    v_power := (v_card->>'base_power')::integer;
    if v_power < 10 or v_power > 600 then
      raise exception 'Selected card POWER is out of range' using errcode = '22023';
    end if;
  end if;

  if v_coins = 0 and v_diamonds = 0 and v_tickets = 0 and
     (v_card is null or jsonb_typeof(v_card) = 'null') then
    raise exception 'Gift has no rewards' using errcode = '22023';
  end if;

  insert into public.players (id, display_name)
  values (v_uid, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (v_uid)
  on conflict (player_id) do nothing;

  insert into public.gift_claims (gift_id, player_id)
  values (p_gift_id, v_uid)
  on conflict (gift_id, player_id) do nothing
  returning id into v_claim_id;

  if v_claim_id is null then
    return jsonb_build_object('ok', false, 'error', 'already_claimed');
  end if;

  update public.wallets
  set coins = coins + v_coins,
      diamonds = diamonds + v_diamonds,
      premium_tickets = premium_tickets + v_tickets,
      updated_at = now()
  where player_id = v_uid;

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
      'description', coalesce(v_card->>'description', ''),
      'visualMotif', coalesce(v_card->>'visual_motif', ''),
      'animationId', coalesce(v_card->>'animation_id', ''),
      'animationScene', coalesce(v_card->>'animation_scene', ''),
      'animationDurationMs', coalesce(nullif(v_card->>'animation_duration_ms', '')::integer, 5000)
    );

    insert into public.player_cards
      (player_id, source_type, source_id, catalog_card_id, card_data)
    values
      (v_uid, 'server_gift', p_gift_id, v_card->>'card_id', v_card_data);
  end if;

  insert into public.player_reward_receipts
    (player_id, source_type, source_id, source_label, rewards, card_data)
  values
    (v_uid, 'server_gift', p_gift_id, v_gift.title, v_gift.rewards, v_card_data);

  return jsonb_build_object(
    'ok', true,
    'gift_id', p_gift_id,
    'coins', v_coins,
    'diamonds', v_diamonds,
    'premium_tickets', v_tickets,
    'card', case when v_card is null or jsonb_typeof(v_card) = 'null'
      then null else jsonb_build_object('card_id', v_card->>'card_id', 'name', v_card->>'name', 'rarity', v_card->>'rarity') end
  );
end;
$$;

create or replace function public.claim_redeem_code_v3(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_code public.redeem_codes%rowtype;
  v_claim_id uuid;
  v_normalized text := upper(btrim(coalesce(p_code, '')));
  v_coins bigint := 0;
  v_diamonds bigint := 0;
  v_tickets integer := 0;
  v_card jsonb;
  v_power integer;
  v_card_data jsonb;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if v_normalized !~ '^[A-Z0-9_-]{4,32}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_code');
  end if;

  select * into v_code
  from public.redeem_codes
  where code = v_normalized
    and is_active = true
    and starts_at <= now()
    and (expires_at is null or expires_at > now())
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'code_unavailable');
  end if;

  if v_code.max_uses is not null and v_code.uses_count >= v_code.max_uses then
    return jsonb_build_object('ok', false, 'error', 'code_exhausted');
  end if;

  if jsonb_typeof(v_code.rewards) <> 'object'
     or exists (
       select 1 from jsonb_object_keys(v_code.rewards) as keys(key)
       where key not in ('coins', 'diamonds', 'premium_tickets', 'card')
     )
     or coalesce(v_code.rewards->>'coins', '0') !~ '^[0-9]{1,15}$'
     or coalesce(v_code.rewards->>'diamonds', '0') !~ '^[0-9]{1,15}$'
     or coalesce(v_code.rewards->>'premium_tickets', '0') !~ '^[0-9]{1,9}$'
  then
    raise exception 'Invalid redeem reward format' using errcode = '22023';
  end if;

  v_coins := coalesce((v_code.rewards->>'coins')::bigint, 0);
  v_diamonds := coalesce((v_code.rewards->>'diamonds')::bigint, 0);
  v_tickets := coalesce((v_code.rewards->>'premium_tickets')::integer, 0);
  v_card := v_code.rewards->'card';

  if v_card is not null and jsonb_typeof(v_card) <> 'null' then
    if jsonb_typeof(v_card) <> 'object'
       or coalesce(v_card->>'card_id', '') !~ '^[A-Z]{3}-[0-9]{3}$'
       or coalesce(v_card->>'name', '') = ''
       or coalesce(v_card->>'emoji', '') = ''
       or coalesce(v_card->>'rarity', '') not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
       or coalesce(v_card->>'pack_key', '') not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
       or coalesce(v_card->>'base_power', '') !~ '^[0-9]{1,3}$'
    then
      raise exception 'Invalid selected card reward' using errcode = '22023';
    end if;
    v_power := (v_card->>'base_power')::integer;
    if v_power < 10 or v_power > 600 then
      raise exception 'Selected card POWER is out of range' using errcode = '22023';
    end if;
  end if;

  if v_coins = 0 and v_diamonds = 0 and v_tickets = 0 and
     (v_card is null or jsonb_typeof(v_card) = 'null') then
    raise exception 'Redeem code has no rewards' using errcode = '22023';
  end if;

  insert into public.players (id, display_name)
  values (v_uid, 'Player')
  on conflict (id) do nothing;

  insert into public.wallets (player_id)
  values (v_uid)
  on conflict (player_id) do nothing;

  insert into public.redeem_code_claims (redeem_code_id, player_id)
  values (v_code.id, v_uid)
  on conflict (redeem_code_id, player_id) do nothing
  returning id into v_claim_id;

  if v_claim_id is null then
    return jsonb_build_object('ok', false, 'error', 'already_redeemed');
  end if;

  update public.redeem_codes
  set uses_count = uses_count + 1
  where id = v_code.id;

  update public.wallets
  set coins = coins + v_coins,
      diamonds = diamonds + v_diamonds,
      premium_tickets = premium_tickets + v_tickets,
      updated_at = now()
  where player_id = v_uid;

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
      'description', coalesce(v_card->>'description', ''),
      'visualMotif', coalesce(v_card->>'visual_motif', ''),
      'animationId', coalesce(v_card->>'animation_id', ''),
      'animationScene', coalesce(v_card->>'animation_scene', ''),
      'animationDurationMs', coalesce(nullif(v_card->>'animation_duration_ms', '')::integer, 5000)
    );

    insert into public.player_cards
      (player_id, source_type, source_id, catalog_card_id, card_data)
    values
      (v_uid, 'redeem_code', v_code.id, v_card->>'card_id', v_card_data);
  end if;

  insert into public.player_reward_receipts
    (player_id, source_type, source_id, source_label, rewards, card_data)
  values
    (v_uid, 'redeem_code', v_code.id, v_code.code, v_code.rewards, v_card_data);

  return jsonb_build_object(
    'ok', true,
    'code', v_normalized,
    'coins', v_coins,
    'diamonds', v_diamonds,
    'premium_tickets', v_tickets,
    'card', case when v_card is null or jsonb_typeof(v_card) = 'null'
      then null else jsonb_build_object('card_id', v_card->>'card_id', 'name', v_card->>'name', 'rarity', v_card->>'rarity') end
  );
end;
$$;

revoke all on function public.claim_server_gift_v3(uuid) from public, anon;
revoke all on function public.claim_redeem_code_v3(text) from public, anon;
grant execute on function public.claim_server_gift_v3(uuid) to authenticated;
grant execute on function public.claim_redeem_code_v3(text) to authenticated;

notify pgrst, 'reload schema';
commit;
