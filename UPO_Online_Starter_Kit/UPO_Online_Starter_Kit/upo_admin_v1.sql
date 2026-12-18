-- UPO Admin Center v1 database migration
-- Safe to run after the initial UPO tables have been created.
begin;

-- Make sure the backend's server-only secret key can use the existing tables.
grant usage on schema public to service_role;
grant select, insert, update, delete on table
  public.players,
  public.wallets,
  public.server_gifts,
  public.gift_claims,
  public.redeem_codes,
  public.redeem_code_claims,
  public.admin_roles
to service_role;

-- Admin announcement feed.
create table if not exists public.server_announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 100),
  body text not null check (char_length(body) between 1 and 2000),
  starts_at timestamptz not null default now(),
  ends_at timestamptz,
  is_published boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check (ends_at is null or ends_at > starts_at)
);

-- Append-only admin activity history.
create table if not exists public.admin_audit_logs (
  id bigint generated always as identity primary key,
  admin_id uuid references auth.users(id) on delete set null,
  action text not null,
  target_type text not null,
  target_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists server_announcements_active_idx
  on public.server_announcements (is_published, starts_at, ends_at);
create index if not exists admin_audit_logs_created_at_idx
  on public.admin_audit_logs (created_at desc);

alter table public.server_announcements enable row level security;
alter table public.admin_audit_logs enable row level security;

revoke all on table public.server_announcements, public.admin_audit_logs
  from anon, authenticated;

grant select on table public.server_announcements to authenticated;
grant select, insert, update, delete on table
  public.server_announcements, public.admin_audit_logs
to service_role;
grant usage, select on sequence public.admin_audit_logs_id_seq to service_role;

drop policy if exists "Players can read active announcements"
  on public.server_announcements;
create policy "Players can read active announcements"
  on public.server_announcements
  for select to authenticated
  using (
    is_published = true
    and starts_at <= now()
    and (ends_at is null or ends_at > now())
  );

-- Atomically claim one global gift and credit the player's wallet.
create or replace function public.claim_server_gift(p_gift_id uuid)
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
       where key not in ('coins', 'diamonds', 'premium_tickets')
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

  return jsonb_build_object(
    'ok', true,
    'gift_id', p_gift_id,
    'coins', v_coins,
    'diamonds', v_diamonds,
    'premium_tickets', v_tickets
  );
end;
$$;

-- Atomically redeem one code per player and enforce the global use limit.
create or replace function public.claim_redeem_code(p_code text)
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
       where key not in ('coins', 'diamonds', 'premium_tickets')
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

  return jsonb_build_object(
    'ok', true,
    'code', v_normalized,
    'coins', v_coins,
    'diamonds', v_diamonds,
    'premium_tickets', v_tickets
  );
end;
$$;

revoke all on function public.claim_server_gift(uuid) from public, anon;
revoke all on function public.claim_redeem_code(text) from public, anon;
grant execute on function public.claim_server_gift(uuid) to authenticated;
grant execute on function public.claim_redeem_code(text) to authenticated;

commit;
