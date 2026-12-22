-- UPO Guest Account Merge V1
-- Copies a verified anonymous player's durable UPO data into an authenticated existing account.
-- The source auth.users row is retained; its original Cloud Save remains as a recovery copy.
-- This routine is callable only by the server's service_role after it verifies BOTH access tokens.

begin;

create table if not exists public.upo_account_migrations (
  source_user_id uuid primary key references auth.users(id) on delete restrict,
  target_user_id uuid not null unique references auth.users(id) on delete cascade,
  migrated_at timestamptz not null default now(),
  summary jsonb not null default '{}'::jsonb
);

alter table public.upo_account_migrations enable row level security;
revoke all on table public.upo_account_migrations from public, anon, authenticated;
grant select, insert, update, delete on table public.upo_account_migrations to service_role;

comment on table public.upo_account_migrations is
  'One-time, server-verified migration ledger for UPO anonymous guest data copied into an existing permanent account.';

create or replace function public.upo_merge_anonymous_account_v1(
  p_source_user_id uuid,
  p_target_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  source_is_anonymous boolean;
  target_is_anonymous boolean;
  existing_migration public.upo_account_migrations%rowtype;
  v_cards bigint := 0;
  v_gift_claims bigint := 0;
  v_redeem_claims bigint := 0;
  v_player_cards bigint := 0;
  v_reward_receipts bigint := 0;
  v_pack_transactions bigint := 0;
  v_evolution_transactions bigint := 0;
  v_mission_progress bigint := 0;
  v_mission_claims bigint := 0;
  v_mission_events bigint := 0;
  v_event_claims bigint := 0;
  v_cloud_saves bigint := 0;
  v_summary jsonb;
begin
  if p_source_user_id is null or p_target_user_id is null or p_source_user_id = p_target_user_id then
    raise exception 'invalid_account_pair' using errcode = '22023';
  end if;

  -- Lock both identities in a deterministic order to prevent simultaneous double merges.
  perform pg_advisory_xact_lock(hashtextextended(least(p_source_user_id::text, p_target_user_id::text), 0));
  perform pg_advisory_xact_lock(hashtextextended(greatest(p_source_user_id::text, p_target_user_id::text), 0));

  select u.is_anonymous into source_is_anonymous
    from auth.users u where u.id = p_source_user_id;
  if not found then
    raise exception 'guest_account_not_found' using errcode = 'P0002';
  end if;
  select u.is_anonymous into target_is_anonymous
    from auth.users u where u.id = p_target_user_id;
  if not found then
    raise exception 'target_account_not_found' using errcode = 'P0002';
  end if;
  if source_is_anonymous is distinct from true then
    raise exception 'source_account_is_not_anonymous' using errcode = '42501';
  end if;
  if target_is_anonymous is distinct from false then
    raise exception 'target_account_must_be_permanent' using errcode = '42501';
  end if;

  select * into existing_migration
    from public.upo_account_migrations
   where source_user_id = p_source_user_id
      or target_user_id = p_target_user_id
   limit 1;

  if found then
    if existing_migration.source_user_id = p_source_user_id
       and existing_migration.target_user_id = p_target_user_id then
      return jsonb_build_object(
        'ok', true,
        'already_migrated', true,
        'migrated_at', existing_migration.migrated_at,
        'summary', existing_migration.summary
      );
    end if;
    raise exception 'account_migration_already_used' using errcode = '23505';
  end if;

  -- Ensure the target has a player row before moving reward and wallet records.
  insert into public.players (id, display_name, created_at)
  select p_target_user_id, p.display_name, p.created_at
    from public.players p
   where p.id = p_source_user_id
  on conflict (id) do nothing;

  -- Merge authoritative server wallet balances. Both source and target balances are retained.
  insert into public.wallets (player_id, coins, diamonds, premium_tickets, updated_at)
  select p_target_user_id, w.coins, w.diamonds, w.premium_tickets, now()
    from public.wallets w
   where w.player_id = p_source_user_id
  on conflict (player_id) do update
    set coins = least(public.wallets.coins::numeric + excluded.coins::numeric, 9223372036854775807)::bigint,
        diamonds = least(public.wallets.diamonds::numeric + excluded.diamonds::numeric, 9223372036854775807)::bigint,
        premium_tickets = least(public.wallets.premium_tickets::numeric + excluded.premium_tickets::numeric, 2147483647)::integer,
        updated_at = now();

  -- Move gifted cards and deduplicate server reward receipts by their source identity.
  insert into public.player_cards (id, player_id, source_type, source_id, catalog_card_id, card_data, claimed_at)
  select c.id, p_target_user_id, c.source_type, c.source_id, c.catalog_card_id, c.card_data, c.claimed_at
    from public.player_cards c
   where c.player_id = p_source_user_id
     and not exists (
       select 1 from public.player_cards t
        where t.player_id = p_target_user_id
          and t.source_type = c.source_type
          and t.source_id = c.source_id
     )
  on conflict (id) do nothing;
  get diagnostics v_player_cards = row_count;
  update public.player_cards set player_id = p_target_user_id
   where player_id = p_source_user_id
     and not exists (
       select 1 from public.player_cards t
        where t.player_id = p_target_user_id
          and t.source_type = public.player_cards.source_type
          and t.source_id = public.player_cards.source_id
     );
  delete from public.player_cards where player_id = p_source_user_id;

  insert into public.player_reward_receipts (
    id, player_id, source_type, source_id, source_label, rewards, card_data, claimed_at
  )
  select r.id, p_target_user_id, r.source_type, r.source_id, r.source_label,
         r.rewards, r.card_data, r.claimed_at
    from public.player_reward_receipts r
   where r.player_id = p_source_user_id
  on conflict (player_id, source_type, source_id) do nothing;
  get diagnostics v_reward_receipts = row_count;
  delete from public.player_reward_receipts where player_id = p_source_user_id;

  insert into public.gift_claims (gift_id, player_id, claimed_at)
  select c.gift_id, p_target_user_id, c.claimed_at
    from public.gift_claims c
   where c.player_id = p_source_user_id
  on conflict (gift_id, player_id) do nothing;
  get diagnostics v_gift_claims = row_count;
  delete from public.gift_claims where player_id = p_source_user_id;

  insert into public.redeem_code_claims (redeem_code_id, player_id, claimed_at)
  select c.redeem_code_id, p_target_user_id, c.claimed_at
    from public.redeem_code_claims c
   where c.player_id = p_source_user_id
  on conflict (redeem_code_id, player_id) do nothing;
  get diagnostics v_redeem_claims = row_count;
  delete from public.redeem_code_claims where player_id = p_source_user_id;

  -- Preserve event and mission reward claim history; an existing target claim wins conflicts.
  insert into public.upo_server_event_claims (event_id, player_id, created_at)
  select c.event_id, p_target_user_id, c.created_at
    from public.upo_server_event_claims c
   where c.player_id = p_source_user_id
  on conflict (event_id, player_id) do nothing;
  get diagnostics v_event_claims = row_count;
  delete from public.upo_server_event_claims where player_id = p_source_user_id;

  insert into public.upo_mission_claims (mission_id, player_id, period_key, rewards, claimed_at)
  select c.mission_id, p_target_user_id, c.period_key, c.rewards, c.claimed_at
    from public.upo_mission_claims c
   where c.player_id = p_source_user_id
  on conflict (mission_id, player_id, period_key) do nothing;
  get diagnostics v_mission_claims = row_count;
  delete from public.upo_mission_claims where player_id = p_source_user_id;

  insert into public.upo_mission_activity_events (player_id, activity_key, idempotency_key, created_at)
  select p_target_user_id, e.activity_key,
         left('guest-migrate:' || p_source_user_id::text || ':' || e.id::text, 160),
         e.created_at
    from public.upo_mission_activity_events e
   where e.player_id = p_source_user_id
  on conflict (player_id, idempotency_key) do nothing;
  get diagnostics v_mission_events = row_count;
  delete from public.upo_mission_activity_events where player_id = p_source_user_id;

  insert into public.upo_mission_progress (mission_id, player_id, period_key, progress, updated_at)
  select p.mission_id, p_target_user_id, p.period_key, p.progress, p.updated_at
    from public.upo_mission_progress p
   where p.player_id = p_source_user_id
  on conflict (mission_id, player_id, period_key) do update
    set progress = public.upo_mission_progress.progress + excluded.progress,
        updated_at = greatest(public.upo_mission_progress.updated_at, excluded.updated_at);
  get diagnostics v_mission_progress = row_count;
  delete from public.upo_mission_progress where player_id = p_source_user_id;

  -- Keep all Online card instances. Server triggers recalculate verified totals for both owners.
  update public.upo_online_cards
     set user_id = p_target_user_id, updated_at = now()
   where user_id = p_source_user_id;
  get diagnostics v_cards = row_count;

  -- Retain both transaction histories. Re-key only guest idempotency collisions, not transaction IDs.
  update public.upo_online_pack_transactions s
     set idempotency_key = gen_random_uuid()
   where s.user_id = p_source_user_id
     and exists (
       select 1 from public.upo_online_pack_transactions t
        where t.user_id = p_target_user_id
          and t.idempotency_key = s.idempotency_key
     );
  update public.upo_online_pack_transactions
     set user_id = p_target_user_id
   where user_id = p_source_user_id;
  get diagnostics v_pack_transactions = row_count;

  update public.upo_online_transactions s
     set idempotency_key = gen_random_uuid()
   where s.user_id = p_source_user_id
     and exists (
       select 1 from public.upo_online_transactions t
        where t.user_id = p_target_user_id
          and t.idempotency_key = s.idempotency_key
     );
  update public.upo_online_transactions
     set user_id = p_target_user_id
   where user_id = p_source_user_id;
  get diagnostics v_evolution_transactions = row_count;

  insert into public.upo_online_pack_state (user_id, pity_legendary, pity_mythic, updated_at)
  select p_target_user_id, s.pity_legendary, s.pity_mythic, now()
    from public.upo_online_pack_state s
   where s.user_id = p_source_user_id
  on conflict (user_id) do update
    set pity_legendary = greatest(public.upo_online_pack_state.pity_legendary, excluded.pity_legendary),
        pity_mythic = greatest(public.upo_online_pack_state.pity_mythic, excluded.pity_mythic),
        updated_at = now();

  -- Existing target profile settings win. If the target has no profile, keep the guest's profile.
  insert into public.upo_online_profiles (
    user_id, display_name, avatar, frame, equipped_title, total_power, card_count,
    is_public, created_at, updated_at, verified_total_power,
    verified_card_count, verified_inventory_updated_at
  )
  select p_target_user_id, p.display_name, p.avatar, p.frame, p.equipped_title,
         p.total_power, p.card_count, p.is_public, p.created_at, now(),
         p.verified_total_power, p.verified_card_count, p.verified_inventory_updated_at
    from public.upo_online_profiles p
   where p.user_id = p_source_user_id
  on conflict (user_id) do nothing;
  delete from public.upo_online_profiles where user_id = p_source_user_id;

  -- Copy guest Cloud Save only when the permanent account has no save for that environment.
  -- Keep the source row and source auth user so the original guest backup remains recoverable.
  insert into public.upo_guest_cloud_saves (user_id, environment, save_data, revision, created_at, updated_at)
  select p_target_user_id, s.environment, s.save_data, s.revision, s.created_at, s.updated_at
    from public.upo_guest_cloud_saves s
   where s.user_id = p_source_user_id
  on conflict (user_id, environment) do nothing;
  get diagnostics v_cloud_saves = row_count;

  -- Source player is now empty of movable records; remove it but keep the anonymous Auth identity.
  delete from public.wallets where player_id = p_source_user_id;
  delete from public.players where id = p_source_user_id;

  perform public.upo_refresh_online_profile(p_target_user_id);

  v_summary := jsonb_build_object(
    'online_cards', v_cards,
    'online_pack_transactions', v_pack_transactions,
    'online_evolution_transactions', v_evolution_transactions,
    'gift_claims', v_gift_claims,
    'redeem_code_claims', v_redeem_claims,
    'player_cards', v_player_cards,
    'player_reward_receipts', v_reward_receipts,
    'event_claims', v_event_claims,
    'mission_claims', v_mission_claims,
    'mission_activity_events', v_mission_events,
    'mission_progress_rows', v_mission_progress,
    'cloud_saves_copied', v_cloud_saves,
    'source_cloud_save_retained', true,
    'wallet_merged', true,
    'target_profile_settings_preferred', true
  );

  insert into public.upo_account_migrations (source_user_id, target_user_id, summary)
  values (p_source_user_id, p_target_user_id, v_summary);

  return jsonb_build_object('ok', true, 'already_migrated', false, 'summary', v_summary);
end;
$function$;

revoke all on function public.upo_merge_anonymous_account_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.upo_merge_anonymous_account_v1(uuid, uuid) to service_role;

comment on function public.upo_merge_anonymous_account_v1(uuid, uuid) is
  'Server-only UPO guest migration. The API must verify the anonymous source token and permanent target token before calling.';

commit;
