-- UPO Admin Operations V1
-- Additive only: seasons, server missions and server control settings.
-- Mission rewards are fixed Coins / Diamonds / Premium Tickets only.
-- No random pack draws or chance-based rewards are created by this migration.

begin;

create table if not exists public.upo_server_seasons (
  id uuid primary key default gen_random_uuid(),
  environment text not null check (environment in ('production','preview')),
  title text not null check (char_length(title) between 1 and 100),
  description text not null default '' check (char_length(description) <= 2000),
  theme_key text not null default 'general' check (char_length(theme_key) between 1 and 40),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  is_published boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

create index if not exists upo_server_seasons_environment_schedule_idx
  on public.upo_server_seasons(environment, is_published, starts_at, ends_at);

alter table public.upo_server_events
  add column if not exists season_id uuid references public.upo_server_seasons(id) on delete set null;

create index if not exists upo_server_events_season_idx
  on public.upo_server_events(environment, season_id, starts_at);

create table if not exists public.upo_server_missions (
  id uuid primary key default gen_random_uuid(),
  environment text not null check (environment in ('production','preview')),
  season_id uuid references public.upo_server_seasons(id) on delete set null,
  title text not null check (char_length(title) between 1 and 100),
  description text not null default '' check (char_length(description) <= 1000),
  activity_key text not null check (activity_key in ('daily_login','evolve_card','event_claim')),
  cadence text not null check (cadence in ('daily','weekly','season','one_time')),
  target_count integer not null default 1 check (target_count between 1 and 1000),
  rewards jsonb not null default '{"coins":0,"diamonds":0,"premium_tickets":0}'::jsonb,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  is_published boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (jsonb_typeof(rewards) = 'object'),
  check (cadence <> 'season' or season_id is not null),
  check (
    not (rewards ? 'card')
    and not (rewards ? 'chance')
    and not (rewards ? 'drop_rate')
    and not (rewards ? 'pack')
  )
);

create index if not exists upo_server_missions_schedule_idx
  on public.upo_server_missions(environment, is_published, starts_at, ends_at, activity_key);

create table if not exists public.upo_mission_progress (
  mission_id uuid not null references public.upo_server_missions(id) on delete cascade,
  player_id uuid not null references auth.users(id) on delete cascade,
  period_key text not null,
  progress integer not null default 0 check (progress >= 0),
  updated_at timestamptz not null default now(),
  primary key(mission_id, player_id, period_key)
);

create index if not exists upo_mission_progress_player_idx
  on public.upo_mission_progress(player_id, updated_at desc);

create table if not exists public.upo_mission_activity_events (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references auth.users(id) on delete cascade,
  activity_key text not null check (activity_key in ('daily_login','evolve_card','event_claim')),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 160),
  created_at timestamptz not null default now(),
  unique(player_id, idempotency_key)
);

create table if not exists public.upo_mission_claims (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references public.upo_server_missions(id) on delete cascade,
  player_id uuid not null references auth.users(id) on delete cascade,
  period_key text not null,
  rewards jsonb not null,
  claimed_at timestamptz not null default now(),
  unique(mission_id, player_id, period_key)
);

create index if not exists upo_mission_claims_player_idx
  on public.upo_mission_claims(player_id, claimed_at desc);

create table if not exists public.upo_server_controls (
  environment text primary key check (environment in ('production','preview')),
  maintenance_enabled boolean not null default false,
  maintenance_message text not null default 'Máy chủ đang bảo trì. Vui lòng quay lại sau.',
  feature_flags jsonb not null default '{"online":true,"pvp":true,"coop":true,"trading":true,"tournaments":true}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  check (char_length(maintenance_message) <= 500),
  check (jsonb_typeof(feature_flags) = 'object')
);

insert into public.upo_server_controls(environment)
values ('production'), ('preview')
on conflict (environment) do nothing;

-- Add mission claims to the existing player reward sync stream without touching
-- balances, cards, or previous reward rows.
alter table public.player_reward_receipts
  drop constraint if exists player_reward_receipts_source_type_check;

alter table public.player_reward_receipts
  add constraint player_reward_receipts_source_type_check
  check (source_type = any (array['server_gift'::text, 'redeem_code'::text, 'admin_card'::text, 'mission'::text]));

alter table public.upo_server_seasons enable row level security;
alter table public.upo_server_missions enable row level security;
alter table public.upo_mission_progress enable row level security;
alter table public.upo_mission_activity_events enable row level security;
alter table public.upo_mission_claims enable row level security;
alter table public.upo_server_controls enable row level security;

revoke all on table public.upo_server_seasons, public.upo_server_missions,
  public.upo_mission_progress, public.upo_mission_activity_events,
  public.upo_mission_claims, public.upo_server_controls from anon, authenticated;

grant select, insert, update, delete on table public.upo_server_seasons,
  public.upo_server_missions, public.upo_mission_progress,
  public.upo_mission_activity_events, public.upo_mission_claims,
  public.upo_server_controls to service_role;

grant select, insert, update, delete on table public.player_reward_receipts to service_role;

create or replace function public.upo_period_key_v1(
  p_cadence text,
  p_season_id uuid
)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case p_cadence
    when 'daily' then to_char((now() at time zone 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD')
    when 'weekly' then to_char(date_trunc('week', now() at time zone 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD')
    when 'season' then coalesce(p_season_id::text, 'no-season')
    else 'once'
  end;
$$;

revoke all on function public.upo_period_key_v1(text,uuid) from public, anon, authenticated;
grant execute on function public.upo_period_key_v1(text,uuid) to service_role;

create or replace function public.upo_record_mission_activity_v1(
  p_user_id uuid,
  p_activity text,
  p_idempotency_key text,
  p_environment text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_mission record;
  v_period text;
  v_count integer := 0;
begin
  if current_user <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_user_id is null
     or p_activity not in ('daily_login','evolve_card','event_claim')
     or p_environment not in ('production','preview')
     or p_idempotency_key is null
     or char_length(p_idempotency_key) not between 1 and 160
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_activity');
  end if;

  insert into public.upo_mission_activity_events(player_id, activity_key, idempotency_key)
  values (p_user_id, p_activity, p_idempotency_key)
  on conflict (player_id, idempotency_key) do nothing
  returning id into v_event_id;

  if v_event_id is null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'updated', 0);
  end if;

  for v_mission in
    select id, cadence, season_id, target_count
    from public.upo_server_missions
    where environment = p_environment
      and activity_key = p_activity
      and is_published = true
      and starts_at <= now()
      and ends_at > now()
      and (cadence <> 'season' or exists (
        select 1 from public.upo_server_seasons s
        where s.id = upo_server_missions.season_id
          and s.environment = p_environment
          and s.is_published = true
          and s.starts_at <= now()
          and s.ends_at > now()
      ))
  loop
    v_period := public.upo_period_key_v1(v_mission.cadence, v_mission.season_id);
    insert into public.upo_mission_progress(mission_id, player_id, period_key, progress)
    values (v_mission.id, p_user_id, v_period, 1)
    on conflict (mission_id, player_id, period_key)
    do update set progress = least(v_mission.target_count, public.upo_mission_progress.progress + 1),
                  updated_at = now();
    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('ok', true, 'duplicate', false, 'updated', v_count);
end;
$$;

revoke all on function public.upo_record_mission_activity_v1(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.upo_record_mission_activity_v1(uuid,text,text,text) to service_role;

create or replace function public.upo_claim_mission_v1(
  p_user_id uuid,
  p_mission_id uuid,
  p_environment text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_mission public.upo_server_missions%rowtype;
  v_progress integer := 0;
  v_period text;
  v_claim_id uuid;
  v_coins bigint := 0;
  v_diamonds bigint := 0;
  v_tickets integer := 0;
begin
  if current_user <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_user_id is null or p_mission_id is null or p_environment not in ('production','preview') then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  select * into v_mission
  from public.upo_server_missions
  where id = p_mission_id
    and environment = p_environment
    and is_published = true
    and starts_at <= now()
    and ends_at > now()
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'mission_unavailable');
  end if;

  if v_mission.cadence = 'season' and not exists (
    select 1 from public.upo_server_seasons s
    where s.id = v_mission.season_id
      and s.environment = p_environment
      and s.is_published = true
      and s.starts_at <= now()
      and s.ends_at > now()
  ) then
    return jsonb_build_object('ok', false, 'error', 'season_unavailable');
  end if;

  v_period := public.upo_period_key_v1(v_mission.cadence, v_mission.season_id);
  select progress into v_progress
  from public.upo_mission_progress
  where mission_id = p_mission_id and player_id = p_user_id and period_key = v_period
  for update;

  if coalesce(v_progress, 0) < v_mission.target_count then
    return jsonb_build_object('ok', false, 'error', 'not_completed',
      'progress', coalesce(v_progress, 0), 'target', v_mission.target_count);
  end if;

  if jsonb_typeof(v_mission.rewards) <> 'object'
     or exists (
       select 1 from jsonb_object_keys(v_mission.rewards) as keys(key)
       where key not in ('coins','diamonds','premium_tickets')
     )
     or coalesce(v_mission.rewards->>'coins','0') !~ '^[0-9]{1,15}$'
     or coalesce(v_mission.rewards->>'diamonds','0') !~ '^[0-9]{1,15}$'
     or coalesce(v_mission.rewards->>'premium_tickets','0') !~ '^[0-9]{1,9}$'
  then
    raise exception 'Invalid mission reward format' using errcode = '22023';
  end if;

  v_coins := coalesce((v_mission.rewards->>'coins')::bigint, 0);
  v_diamonds := coalesce((v_mission.rewards->>'diamonds')::bigint, 0);
  v_tickets := coalesce((v_mission.rewards->>'premium_tickets')::integer, 0);

  if v_coins = 0 and v_diamonds = 0 and v_tickets = 0 then
    raise exception 'Mission has no rewards' using errcode = '22023';
  end if;

  insert into public.players(id, display_name)
  values (p_user_id, 'Player')
  on conflict (id) do nothing;
  insert into public.wallets(player_id)
  values (p_user_id)
  on conflict (player_id) do nothing;

  insert into public.upo_mission_claims(mission_id, player_id, period_key, rewards)
  values (p_mission_id, p_user_id, v_period, v_mission.rewards)
  on conflict (mission_id, player_id, period_key) do nothing
  returning id into v_claim_id;

  if v_claim_id is null then
    return jsonb_build_object('ok', false, 'error', 'already_claimed');
  end if;

  update public.wallets
  set coins = coins + v_coins,
      diamonds = diamonds + v_diamonds,
      premium_tickets = premium_tickets + v_tickets,
      updated_at = now()
  where player_id = p_user_id;

  insert into public.player_reward_receipts
    (player_id, source_type, source_id, source_label, rewards, card_data)
  values
    (p_user_id, 'mission', v_claim_id, v_mission.title, v_mission.rewards, null);

  return jsonb_build_object(
    'ok', true,
    'mission_id', p_mission_id,
    'claim_id', v_claim_id,
    'title', v_mission.title,
    'rewards', v_mission.rewards
  );
end;
$$;

revoke all on function public.upo_claim_mission_v1(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.upo_claim_mission_v1(uuid,uuid,text) to service_role;

notify pgrst, 'reload schema';
commit;
