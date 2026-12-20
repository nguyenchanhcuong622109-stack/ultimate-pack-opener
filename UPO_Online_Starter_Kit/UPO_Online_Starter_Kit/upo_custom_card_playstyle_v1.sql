-- UPO Custom Card Playstyle V1
-- Additive only: existing custom cards default to no assigned Playstyle.
begin;

alter table public.upo_custom_cards
  add column if not exists playstyle_mode text not null default 'none',
  add column if not exists playstyle_key text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.upo_custom_cards'::regclass
      and conname = 'upo_custom_cards_playstyle_mode_key_v1_check'
  ) then
    alter table public.upo_custom_cards
      add constraint upo_custom_cards_playstyle_mode_key_v1_check
      check (
        (playstyle_mode = 'none' and playstyle_key is null)
        or
        (playstyle_mode in ('tendency','fixed') and
         playstyle_key in ('speed','aggressive','defensive','balanced','control','synergy'))
      );
  end if;
end;
$$;

comment on column public.upo_custom_cards.playstyle_mode is
  'Admin assignment mode: none, tendency (works with team Playstyle), or fixed.';
comment on column public.upo_custom_cards.playstyle_key is
  'Optional individual Playstyle key; only set for tendency/fixed modes. Effects are eligible at base POWER >= 400.';

create or replace function public.upo_admin_update_custom_card_owned_v2(
  p_card_id text,
  p_name text,
  p_emoji text,
  p_rarity text,
  p_power integer,
  p_pack_key text,
  p_pack_name text,
  p_description text,
  p_version integer,
  p_playstyle_mode text,
  p_playstyle_key text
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
     or p_version is null or p_version < 1
     or p_playstyle_mode is null or p_playstyle_mode not in ('none','tendency','fixed')
     or (p_playstyle_mode = 'none' and p_playstyle_key is not null)
     or (p_playstyle_mode in ('tendency','fixed') and
         (p_playstyle_key is null or p_playstyle_key not in ('speed','aggressive','defensive','balanced','control','synergy'))) then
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
        'customCardVersion', p_version,
        'playstyleMode', p_playstyle_mode,
        'playstyleKey', p_playstyle_key,
        'playstyleEligible', p_power >= 400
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
    'customCardVersion', p_version,
        'playstyleMode', p_playstyle_mode,
        'playstyleKey', p_playstyle_key,
        'playstyleEligible', p_power >= 400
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

revoke all on function public.upo_admin_update_custom_card_owned_v2(text,text,text,text,integer,text,text,text,integer,text,text)
  from public, anon, authenticated;
grant execute on function public.upo_admin_update_custom_card_owned_v2(text,text,text,text,integer,text,text,text,integer,text,text)
  to service_role;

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
      'customCardVersion', v_card.revision,
      'playstyleMode', v_card.playstyle_mode,
      'playstyleKey', v_card.playstyle_key,
      'playstyleEligible', v_card.power >= 400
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
