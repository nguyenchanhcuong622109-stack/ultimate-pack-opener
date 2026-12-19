-- UPO Card Creator V1 - compatible extension of the existing custom-card schema.
-- This migration preserves the existing public.upo_custom_cards table and columns.
-- It adds per-pack probabilities, update policy metadata, and server-only grant/update RPCs.

begin;

-- Existing Card Creator table is retained. Its previous minimum Card ID length was 8;
-- allow the current UPO-compatible format CUS-001 (7 chars), still validated by the server.
do $$
declare
  v_constraint record;
begin
  -- The existing project used a minimum Card ID length of 8. Remove only
  -- the length check on card_id, retaining unrelated Card Creator constraints.
  for v_constraint in
    select conname
    from pg_constraint
    where conrelid = 'public.upo_custom_cards'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%card_id%'
      and (
        pg_get_constraintdef(oid) ilike '%char_length%'
        or pg_get_constraintdef(oid) ilike '%length%'
      )
  loop
    execute format('alter table public.upo_custom_cards drop constraint %I', v_constraint.conname);
  end loop;
end;
$$;

alter table public.upo_custom_cards
  add constraint upo_custom_cards_card_id_v1_check
  check (char_length(card_id) between 7 and 100);

alter table public.upo_custom_cards
  add column if not exists pack_key text not null default 'pokemon',
  add column if not exists pack_rules jsonb not null default '[]'::jsonb,
  add column if not exists update_existing_version integer not null default 1;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.upo_custom_cards'::regclass
      and conname = 'upo_custom_cards_pack_key_v1_check'
  ) then
    alter table public.upo_custom_cards
      add constraint upo_custom_cards_pack_key_v1_check
      check (pack_key in ('pokemon','football','meme','basketball','anime_heroes','supercar'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.upo_custom_cards'::regclass
      and conname = 'upo_custom_cards_pack_rules_v1_check'
  ) then
    alter table public.upo_custom_cards
      add constraint upo_custom_cards_pack_rules_v1_check
      check (jsonb_typeof(pack_rules) = 'array');
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.upo_custom_cards'::regclass
      and conname = 'upo_custom_cards_update_existing_version_v1_check'
  ) then
    alter table public.upo_custom_cards
      add constraint upo_custom_cards_update_existing_version_v1_check
      check (update_existing_version between 1 and revision);
  end if;
end;
$$;

create index if not exists upo_custom_cards_environment_publish_idx
  on public.upo_custom_cards (environment, is_published, include_in_catalog, include_in_pack);

-- Keep Admin-only access. The table already has RLS enabled in the current project.
alter table public.upo_custom_cards enable row level security;
revoke all on table public.upo_custom_cards from public, anon, authenticated;
grant select, insert, update, delete on table public.upo_custom_cards to service_role;

-- A card's custom drop probabilities are percentages applied after the pack has
-- rolled the matching rarity. The sum for one environment + pack + rarity is <= 100.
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
  for v_rule in
    select value from jsonb_array_elements(new.pack_rules) as rule_rows(value)
  loop
    if jsonb_typeof(v_rule) <> 'object' then
      raise exception 'Invalid Card Creator pack rule' using errcode = '22023';
    end if;
    v_pack := v_rule->>'pack_key';
    v_weight_text := v_rule->>'drop_weight';
    if v_pack is null
       or v_pack not in ('pokemon','football','meme','basketball','anime_heroes','supercar')
       or v_weight_text is null
       or v_weight_text !~ '^[0-9]+(\.[0-9]{1,4})?$' then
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

  if new.is_published = true and new.include_in_pack = true then
    for v_pack in
      select distinct value->>'pack_key'
      from jsonb_array_elements(new.pack_rules) as rule_rows(value)
      order by 1
    loop
      perform pg_advisory_xact_lock(
        hashtext('upo-custom-card:' || new.environment || ':' || v_pack || ':' || new.rarity)::bigint
      );

      select coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from public.upo_custom_cards existing
      cross join lateral jsonb_array_elements(existing.pack_rules) as rule(value)
      where existing.id is distinct from new.id
        and existing.environment = new.environment
        and existing.is_published = true
        and existing.include_in_pack = true
        and existing.rarity = new.rarity
        and rule.value->>'pack_key' = v_pack;

      select v_total + coalesce(sum((rule.value->>'drop_weight')::numeric), 0)
        into v_total
      from jsonb_array_elements(new.pack_rules) as rule(value)
      where rule.value->>'pack_key' = v_pack;

      if v_total > 100.0000 then
        raise exception 'Combined custom-card probability for pack % and rarity % cannot exceed 100%% (current total: %)',
          v_pack, new.rarity, v_total using errcode = '22023';
      end if;
    end loop;
  end if;

  return new;
end;
$$;

drop trigger if exists upo_custom_cards_validate_rules on public.upo_custom_cards;
create trigger upo_custom_cards_validate_rules
before insert or update of rarity, is_published, include_in_pack, pack_rules, environment
on public.upo_custom_cards
for each row execute function public.upo_validate_custom_card_rules_v1();

revoke all on function public.upo_validate_custom_card_rules_v1() from public, anon, authenticated;

-- Allow Admin grants to flow through the existing Player Sync receipt pipeline.
alter table public.player_reward_receipts
  drop constraint if exists player_reward_receipts_source_type_check;
alter table public.player_reward_receipts
  add constraint player_reward_receipts_source_type_check
  check (source_type in ('server_gift','redeem_code','admin_card'));

-- Update existing server-owned copies and reward receipts when Admin chooses
-- "apply to owned". Local browser saves use the versioned public feed.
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
  v_users uuid[];
begin
  if p_card_id is null or p_card_id !~ '^CUS-[0-9]{3}$'
     or p_name is null or p_emoji is null
     or p_rarity is null or p_rarity not in (
       'Common','Uncommon','Rare','Epic','Legendary','Mythic',
       'Divine','Secret','Celestival','Transcendent','Limited'
     )
     or p_power is null or p_power not between 10 and 600
     or p_pack_key is null or p_pack_key not in (
       'pokemon','football','meme','basketball','anime_heroes','supercar'
     )
     or p_version is null or p_version < 1 then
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
        'description', coalesce(p_description, ''), 'isCustomCard', true,
        'customCardVersion', p_version
      ),
      updated_at = now()
  where c.card_id = p_card_id;
  get diagnostics v_online_count = row_count;

  select coalesce(array_agg(distinct c.user_id), '{}'::uuid[])
    into v_users
  from public.upo_online_cards c
  where c.card_id = p_card_id;

  if cardinality(v_users) > 0 then
    insert into public.upo_online_profiles (
      user_id, verified_card_count, verified_total_power,
      verified_inventory_updated_at, updated_at
    )
    select user_id, count(*)::integer, coalesce(sum(power),0)::integer, now(), now()
    from public.upo_online_cards
    where user_id = any(v_users)
    group by user_id
    on conflict (user_id) do update
      set verified_card_count = excluded.verified_card_count,
          verified_total_power = excluded.verified_total_power,
          verified_inventory_updated_at = excluded.verified_inventory_updated_at,
          updated_at = excluded.updated_at;
  end if;

  update public.player_reward_receipts r
  set card_data = coalesce(r.card_data, '{}'::jsonb) || jsonb_build_object(
    'cardId', p_card_id, 'name', p_name, 'emoji', p_emoji,
    'rarity', p_rarity, 'pack', p_pack_name, 'packKey', p_pack_key,
    'basePower', p_power,
    'power', least(600, round(p_power * (1 + ((greatest(1, least(10, coalesce(nullif(r.card_data->>'starLevel','')::integer,1))) - 1) * 0.05)))::integer),
    'description', coalesce(p_description, ''), 'isCustomCard', true,
    'customCardVersion', p_version
  )
  where r.card_data->>'cardId' = p_card_id;
  get diagnostics v_receipt_count = row_count;

  return jsonb_build_object(
    'ok', true,
    'online_inventory_updated', v_online_count,
    'reward_receipts_updated', v_receipt_count
  );
end;
$$;

revoke all on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_update_custom_card_owned_v1(text,text,text,text,integer,text,text,text,integer)
  to service_role;

-- Atomic Admin grant: each copy is inserted both into Player Sync receipts
-- and the Online inventory. No wallets or economy balances are changed.
create or replace function public.upo_admin_grant_custom_card_v1(
  p_user_id uuid,
  p_custom_card_id uuid,
  p_environment text,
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
  v_index integer;
begin
  if p_user_id is null or p_custom_card_id is null
     or p_environment is null or p_environment not in ('production','preview')
     or p_quantity is null or p_quantity < 1 or p_quantity > 10 then
    raise exception 'Invalid Admin card grant request' using errcode = '22023';
  end if;

  select * into v_card
  from public.upo_custom_cards
  where id = p_custom_card_id
    and environment = p_environment;
  if not found then
    raise exception 'Custom card not found in this environment' using errcode = 'P0002';
  end if;

  v_pack_name := case v_card.pack_key
    when 'pokemon' then 'POKÉMON'
    when 'football' then 'FOOTBALL'
    when 'meme' then 'MEME'
    when 'basketball' then 'BASKETBALL'
    when 'anime_heroes' then 'ANIME HEROES'
    when 'supercar' then 'SUPERCAR'
    else 'CUSTOM'
  end;

  insert into public.players (id, display_name)
  values (p_user_id, 'UPO PLAYER')
  on conflict (id) do nothing;

  for v_index in 1..p_quantity loop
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
      'description', coalesce(v_card.description, ''),
      'animationId', 'UAS-CUSTOM-' || v_card.card_id,
      'animationScene', v_card.name || ' xuất hiện trong một cảnh riêng của UPO.',
      'animationDurationMs', 5000,
      'isCustomCard', true,
      'customCardVersion', v_card.revision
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

  return jsonb_build_object('ok', true, 'granted', p_quantity, 'card_id', v_card.card_id);
end;
$$;

revoke all on function public.upo_admin_grant_custom_card_v1(uuid,uuid,text,integer)
  from public, anon, authenticated;
grant execute on function public.upo_admin_grant_custom_card_v1(uuid,uuid,text,integer)
  to service_role;

commit;
