-- UPO Card Creator V1
-- Additive migration for Admin-created cards, public catalogue visibility,
-- pack drop rules, and grants to the existing local + Online inventory paths.
-- Requires the existing UPO Admin V1, Player Sync V1, and Online Inventory V1 tables.

begin;

create table if not exists public.upo_custom_cards (
  id uuid primary key default gen_random_uuid(),
  card_id text not null unique
    check (card_id ~ '^CUS-[0-9]{3}$'),
  name text not null check (char_length(name) between 1 and 60),
  emoji text not null check (char_length(emoji) between 1 and 12),
  rarity text not null check (rarity in (
    'Common','Uncommon','Rare','Epic','Legendary','Mythic',
    'Divine','Secret','Celestival','Transcendent','Limited'
  )),
  power integer not null check (power between 10 and 600),
  pack_key text not null check (pack_key in (
    'pokemon','football','meme','basketball','anime_heroes','supercar'
  )),
  description text not null default '' check (char_length(description) <= 240),
  catalog_published boolean not null default true,
  pack_rules jsonb not null default '[]'::jsonb
    check (jsonb_typeof(pack_rules) = 'array'),
  is_active boolean not null default true,
  version integer not null default 1 check (version >= 1),
  update_existing_version integer not null default 1
    check (update_existing_version between 1 and version),
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists upo_custom_cards_active_idx
  on public.upo_custom_cards (is_active, catalog_published, rarity);
create index if not exists upo_custom_cards_card_id_idx
  on public.upo_custom_cards (card_id);

alter table public.upo_custom_cards enable row level security;
revoke all on table public.upo_custom_cards from public, anon, authenticated;
grant select, insert, update, delete on table public.upo_custom_cards to service_role;

create or replace function public.upo_validate_custom_card_rules_v1()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
  v_rule jsonb;
  v_pack text;
  v_weight_text text;
  v_weight numeric;
  v_total numeric;
  v_keys text[];
begin
  if jsonb_typeof(new.pack_rules) <> 'array' then
    raise exception 'Card Creator pack_rules must be a JSON array' using errcode = '22023';
  end if;

  v_keys := array[]::text[];
  for v_rule in select value from jsonb_array_elements(new.pack_rules) as rule_rows(value)
  loop
    if jsonb_typeof(v_rule) <> 'object' then
      raise exception 'Invalid Card Creator pack rule' using errcode = '22023';
    end if;
    v_pack := v_rule->>'pack_key';
    v_weight_text := v_rule->>'drop_weight';
    if v_pack is null or v_pack not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
       or v_weight_text is null or v_weight_text !~ '^[0-9]+(\.[0-9]{1,4})?$' then
      raise exception 'Invalid Card Creator pack key or drop probability' using errcode = '22023';
    end if;
    v_weight := v_weight_text::numeric;
    if v_weight <= 0 or v_weight > 100 then
      raise exception 'Each custom-card drop probability must be greater than 0 and at most 100' using errcode = '22023';
    end if;
    if v_pack = any(v_keys) then
      raise exception 'A custom card can have only one rule per pack' using errcode = '22023';
    end if;
    v_keys := array_append(v_keys, v_pack);
  end loop;

  if new.is_active then
    for v_pack in
      select distinct value->>'pack_key'
      from jsonb_array_elements(new.pack_rules) as rule_rows(value)
      order by 1
    loop
      perform pg_advisory_xact_lock(hashtext('upo-custom-card:' || v_pack || ':' || new.rarity)::bigint);
      select coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from public.upo_custom_cards existing
      cross join lateral jsonb_array_elements(existing.pack_rules) as rule(value)
      where existing.id is distinct from new.id
        and existing.is_active = true
        and existing.rarity = new.rarity
        and rule.value->>'pack_key' = v_pack;

      select v_total + coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from jsonb_array_elements(new.pack_rules) as rule(value)
      where rule.value->>'pack_key' = v_pack;

      if v_total > 100.0000 then
        raise exception 'Combined custom-card probability for pack % and rarity % cannot exceed 100%% (current total: %)', v_pack, new.rarity, v_total
          using errcode = '22023';
      end if;
    end loop;
  end if;

  return new;
end;
$$;

drop trigger if exists upo_custom_cards_validate_rules on public.upo_custom_cards;
create trigger upo_custom_cards_validate_rules
before insert or update of rarity, is_active, pack_rules
on public.upo_custom_cards
for each row execute function public.upo_validate_custom_card_rules_v1();

revoke all on function public.upo_validate_custom_card_rules_v1() from public, anon, authenticated;

-- Allow one-time Admin grants to flow through the existing player sync receipt path.
alter table public.player_reward_receipts
  drop constraint if exists player_reward_receipts_source_type_check;
alter table public.player_reward_receipts
  add constraint player_reward_receipts_source_type_check
  check (source_type in ('server_gift','redeem_code','admin_card'));

-- A trusted server-only update operation. It updates the current Online inventory and
-- the unsynchronized/synchronized receipt snapshots; browser saves receive the same
-- versioned update instructions through GET /api/custom-cards.
create or replace function public.upo_admin_update_custom_card_owned_v1(
  p_card_id text,
  p_name text,
  p_emoji text,
  p_rarity text,
  p_power integer,
  p_pack_key text,
  p_pack_name text,
  p_description text,
  p_version integer
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_online_count integer := 0;
  v_receipt_count integer := 0;
begin
  if p_card_id !~ '^CUS-[0-9]{3}$'
     or p_rarity not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
     or p_power not between 10 and 600
     or p_pack_key not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
     or p_version < 1 then
    raise exception 'Invalid Card Creator update values' using errcode = '22023';
  end if;

  update public.upo_online_cards c
  set rarity = p_rarity,
      base_power = p_power,
      power = least(600, round(p_power * (1 + ((greatest(1, least(10, c.star_level)) - 1) * 0.05)))::integer),
      card_data = coalesce(c.card_data, '{}'::jsonb) || jsonb_build_object(
        'cardId', p_card_id, 'name', p_name, 'emoji', p_emoji,
        'rarity', p_rarity, 'pack', p_pack_name, 'packKey', p_pack_key,
        'basePower', p_power,
        'power', least(600, round(p_power * (1 + ((greatest(1, least(10, c.star_level)) - 1) * 0.05)))::integer),
        'description', p_description, 'isCustomCard', true,
        'customCardVersion', p_version
      ),
      updated_at = now()
  where c.card_id = p_card_id;
  get diagnostics v_online_count = row_count;

  update public.player_reward_receipts r
  set card_data = coalesce(r.card_data, '{}'::jsonb) || jsonb_build_object(
    'cardId', p_card_id, 'name', p_name, 'emoji', p_emoji,
    'rarity', p_rarity, 'pack', p_pack_name, 'packKey', p_pack_key,
    'basePower', p_power,
    'power', least(600, round(p_power * (1 + ((greatest(1, least(10, coalesce(nullif(r.card_data->>'starLevel','')::integer,1))) - 1) * 0.05)))::integer),
    'description', p_description, 'isCustomCard', true,
    'customCardVersion', p_version
  )
  where r.card_data->>'cardId' = p_card_id;
  get diagnostics v_receipt_count = row_count;

  return jsonb_build_object('ok', true, 'online_inventory_updated', v_online_count, 'reward_receipts_updated', v_receipt_count);
end;
$$;

revoke all on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  to service_role;

-- Atomic Admin grant. Each granted copy creates a one-time sync receipt (local collection)
-- and a server-owned Online inventory row (Online collection), without changing wallets.
create or replace function public.upo_admin_grant_custom_card_v1(
  p_user_id uuid,
  p_custom_card_id uuid,
  p_quantity integer
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_card public.upo_custom_cards%rowtype;
  v_pack_name text;
  v_instance_id uuid;
  v_source_id uuid;
  v_data jsonb;
  v_granted integer := 0;
begin
  if p_user_id is null or p_custom_card_id is null
     or p_quantity is null or p_quantity < 1 or p_quantity > 10 then
    raise exception 'Invalid Admin card grant request' using errcode = '22023';
  end if;

  select * into v_card
  from public.upo_custom_cards
  where id = p_custom_card_id;
  if not found then
    raise exception 'Custom card not found' using errcode = 'P0002';
  end if;

  select case v_card.pack_key
    when 'pokemon' then 'POKÉMON'
    when 'football' then 'FOOTBALL'
    when 'meme' then 'MEME'
    when 'basketball' then 'BASKETBALL'
    when 'anime_heroes' then 'ANIME HEROES'
    when 'supercar' then 'SUPERCAR'
  end into v_pack_name;

  insert into public.players (id, display_name)
  values (p_user_id, 'UPO PLAYER')
  on conflict (id) do nothing;

  for v_granted in 1..p_quantity loop
    v_instance_id := gen_random_uuid();
    v_source_id := gen_random_uuid();
    v_data := jsonb_build_object(
      'id', v_instance_id::text,
      'cardId', v_card.card_id,
      'name', v_card.name,
      'emoji', v_card.emoji,
      'rarity', v_card.rarity,
      'pack', v_pack_name,
      'packKey', v_card.pack_key,
      'fav', false,
      'favorite', false,
      'power', v_card.power,
      'basePower', v_card.power,
      'starLevel', 1,
      'evolutionLevel', 1,
      'variant', 'Normal',
      'description', v_card.description,
      'animationId', 'UAS-CUSTOM-' || v_card.card_id,
      'animationScene', v_card.name || ' xuất hiện trong một cảnh riêng của UPO.',
      'animationDurationMs', 5000,
      'isCustomCard', true,
      'customCardVersion', v_card.version
    );

    insert into public.player_reward_receipts
      (player_id, source_type, source_id, source_label, rewards, card_data)
    values
      (p_user_id, 'admin_card', v_source_id, 'Admin grant · ' || v_card.name, '{}'::jsonb, v_data);

    insert into public.upo_online_cards (
      card_instance_id, user_id, card_id, pack_key, rarity, variant,
      base_power, power, star_level, obtained_via, source_reference,
      acquired_at, updated_at, card_data
    ) values (
      v_instance_id, p_user_id, v_card.card_id, v_card.pack_key, v_card.rarity,
      'Normal', v_card.power, v_card.power, 1, 'admin',
      'admin-card:' || v_source_id::text, now(), now(), v_data
    );
  end loop;

  return jsonb_build_object('ok', true, 'granted', p_quantity, 'card_id', v_card.card_id);
end;
$$;

revoke all on function public.upo_admin_grant_custom_card_v1(uuid,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_grant_custom_card_v1(uuid,uuid,integer)
  to service_role;

commit;
 then
      raise exception 'Invalid Card Creator pack key or drop probability' using errcode = '22023';
    end if;
    v_weight := v_weight_text::numeric;
    if v_weight <= 0 or v_weight > 100 then
      raise exception 'Each custom-card drop probability must be greater than 0 and at most 100' using errcode = '22023';
    end if;
    if v_pack = any(v_keys) then
      raise exception 'A custom card can have only one rule per pack' using errcode = '22023';
    end if;
    v_keys := array_append(v_keys, v_pack);
  end loop;

  if new.is_active then
    for v_pack in
      select distinct value->>'pack_key'
      from jsonb_array_elements(new.pack_rules) as rule_rows(value)
      order by 1
    loop
      perform pg_advisory_xact_lock(hashtext('upo-custom-card:' || v_pack || ':' || new.rarity)::bigint);
      select coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from public.upo_custom_cards existing
      cross join lateral jsonb_array_elements(existing.pack_rules) as rule(value)
      where existing.id is distinct from new.id
        and existing.is_active = true
        and existing.rarity = new.rarity
        and rule.value->>'pack_key' = v_pack;

      select v_total + coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from jsonb_array_elements(new.pack_rules) as rule(value)
      where rule.value->>'pack_key' = v_pack;

      if v_total > 100.0000 then
        raise exception 'Combined custom-card probability for pack % and rarity % cannot exceed 100%% (current total: %)', v_pack, new.rarity, v_total
          using errcode = '22023';
      end if;
    end loop;
  end if;

  return new;
end;
$$;

drop trigger if exists upo_custom_cards_validate_rules on public.upo_custom_cards;
create trigger upo_custom_cards_validate_rules
before insert or update of rarity, is_active, pack_rules
on public.upo_custom_cards
for each row execute function public.upo_validate_custom_card_rules_v1();

revoke all on function public.upo_validate_custom_card_rules_v1() from public, anon, authenticated;

-- Allow one-time Admin grants to flow through the existing player sync receipt path.
alter table public.player_reward_receipts
  drop constraint if exists player_reward_receipts_source_type_check;
alter table public.player_reward_receipts
  add constraint player_reward_receipts_source_type_check
  check (source_type in ('server_gift','redeem_code','admin_card'));

-- A trusted server-only update operation. It updates the current Online inventory and
-- the unsynchronized/synchronized receipt snapshots; browser saves receive the same
-- versioned update instructions through GET /api/custom-cards.
create or replace function public.upo_admin_update_custom_card_owned_v1(
  p_card_id text,
  p_name text,
  p_emoji text,
  p_rarity text,
  p_power integer,
  p_pack_key text,
  p_pack_name text,
  p_description text,
  p_version integer
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_online_count integer := 0;
  v_receipt_count integer := 0;
begin
  if p_card_id !~ '^CUS-[0-9]{3}$'
     or p_rarity not in ('Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited')
     or p_power not between 10 and 600
     or p_pack_key not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
     or p_version < 1 then
    raise exception 'Invalid Card Creator update values' using errcode = '22023';
  end if;

  update public.upo_online_cards c
  set rarity = p_rarity,
      base_power = p_power,
      power = least(600, round(p_power * (1 + ((greatest(1, least(10, c.star_level)) - 1) * 0.05)))::integer),
      card_data = coalesce(c.card_data, '{}'::jsonb) || jsonb_build_object(
        'cardId', p_card_id, 'name', p_name, 'emoji', p_emoji,
        'rarity', p_rarity, 'pack', p_pack_name, 'packKey', p_pack_key,
        'basePower', p_power,
        'power', least(600, round(p_power * (1 + ((greatest(1, least(10, c.star_level)) - 1) * 0.05)))::integer),
        'description', p_description, 'isCustomCard', true,
        'customCardVersion', p_version
      ),
      updated_at = now()
  where c.card_id = p_card_id;
  get diagnostics v_online_count = row_count;

  update public.player_reward_receipts r
  set card_data = coalesce(r.card_data, '{}'::jsonb) || jsonb_build_object(
    'cardId', p_card_id, 'name', p_name, 'emoji', p_emoji,
    'rarity', p_rarity, 'pack', p_pack_name, 'packKey', p_pack_key,
    'basePower', p_power,
    'power', least(600, round(p_power * (1 + ((greatest(1, least(10, coalesce(nullif(r.card_data->>'starLevel','')::integer,1))) - 1) * 0.05)))::integer),
    'description', p_description, 'isCustomCard', true,
    'customCardVersion', p_version
  )
  where r.card_data->>'cardId' = p_card_id;
  get diagnostics v_receipt_count = row_count;

  return jsonb_build_object('ok', true, 'online_inventory_updated', v_online_count, 'reward_receipts_updated', v_receipt_count);
end;
$$;

revoke all on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  to service_role;

-- Atomic Admin grant. Each granted copy creates a one-time sync receipt (local collection)
-- and a server-owned Online inventory row (Online collection), without changing wallets.
create or replace function public.upo_admin_grant_custom_card_v1(
  p_user_id uuid,
  p_custom_card_id uuid,
  p_quantity integer
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_card public.upo_custom_cards%rowtype;
  v_pack_name text;
  v_instance_id uuid;
  v_source_id uuid;
  v_data jsonb;
  v_granted integer := 0;
begin
  if p_user_id is null or p_custom_card_id is null
     or p_quantity is null or p_quantity < 1 or p_quantity > 10 then
    raise exception 'Invalid Admin card grant request' using errcode = '22023';
  end if;

  select * into v_card
  from public.upo_custom_cards
  where id = p_custom_card_id;
  if not found then
    raise exception 'Custom card not found' using errcode = 'P0002';
  end if;

  select case v_card.pack_key
    when 'pokemon' then 'POKÉMON'
    when 'football' then 'FOOTBALL'
    when 'meme' then 'MEME'
    when 'basketball' then 'BASKETBALL'
    when 'anime_heroes' then 'ANIME HEROES'
    when 'supercar' then 'SUPERCAR'
  end into v_pack_name;

  insert into public.players (id, display_name)
  values (p_user_id, 'UPO PLAYER')
  on conflict (id) do nothing;

  for v_granted in 1..p_quantity loop
    v_instance_id := gen_random_uuid();
    v_source_id := gen_random_uuid();
    v_data := jsonb_build_object(
      'id', v_instance_id::text,
      'cardId', v_card.card_id,
      'name', v_card.name,
      'emoji', v_card.emoji,
      'rarity', v_card.rarity,
      'pack', v_pack_name,
      'packKey', v_card.pack_key,
      'fav', false,
      'favorite', false,
      'power', v_card.power,
      'basePower', v_card.power,
      'starLevel', 1,
      'evolutionLevel', 1,
      'variant', 'Normal',
      'description', v_card.description,
      'animationId', 'UAS-CUSTOM-' || v_card.card_id,
      'animationScene', v_card.name || ' xuất hiện trong một cảnh riêng của UPO.',
      'animationDurationMs', 5000,
      'isCustomCard', true,
      'customCardVersion', v_card.version
    );

    insert into public.player_reward_receipts
      (player_id, source_type, source_id, source_label, rewards, card_data)
    values
      (p_user_id, 'admin_card', v_source_id, 'Admin grant · ' || v_card.name, '{}'::jsonb, v_data);

    insert into public.upo_online_cards (
      card_instance_id, user_id, card_id, pack_key, rarity, variant,
      base_power, power, star_level, obtained_via, source_reference,
      acquired_at, updated_at, card_data
    ) values (
      v_instance_id, p_user_id, v_card.card_id, v_card.pack_key, v_card.rarity,
      'Normal', v_card.power, v_card.power, 1, 'admin',
      'admin-card:' || v_source_id::text, now(), now(), v_data
    );
  end loop;

  return jsonb_build_object('ok', true, 'granted', p_quantity, 'card_id', v_card.card_id);
end;
$$;

revoke all on function public.upo_admin_grant_custom_card_v1(uuid,uuid,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_grant_custom_card_v1(uuid,uuid,integer)
  to service_role;

commit;
