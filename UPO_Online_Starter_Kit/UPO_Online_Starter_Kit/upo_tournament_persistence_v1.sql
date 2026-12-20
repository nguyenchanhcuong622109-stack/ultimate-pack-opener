-- UPO Tournament Persistence V1
-- Stores the complete server-authoritative tournament state outside Render's ephemeral filesystem.
-- Tokens remain server-only inside tournament_data; client roles receive no table access.

create table if not exists public.upo_tournaments (
  environment text not null
    constraint upo_tournaments_environment_check
    check (environment in ('preview', 'production')),
  code text not null
    constraint upo_tournaments_code_check
    check (code ~ '^[A-Z0-9]{6}$'),
  tournament_data jsonb not null
    constraint upo_tournaments_data_check
    check (jsonb_typeof(tournament_data) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint upo_tournaments_pkey primary key (environment, code)
);

alter table public.upo_tournaments enable row level security;

revoke all on table public.upo_tournaments from public, anon, authenticated;
grant select, insert, update, delete on table public.upo_tournaments to service_role;

comment on table public.upo_tournaments is
  'UPO server-authoritative tournament snapshots. Contains private entrant/host tokens and is accessible only to the server service role.';
