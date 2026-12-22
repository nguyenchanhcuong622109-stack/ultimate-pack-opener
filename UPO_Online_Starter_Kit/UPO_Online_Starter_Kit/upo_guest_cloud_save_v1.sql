begin;

create table public.upo_guest_cloud_saves (
  user_id uuid not null references auth.users(id) on delete cascade,
  environment text not null check (environment in ('production', 'preview')),
  save_data jsonb not null,
  revision bigint not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, environment),
  constraint upo_guest_cloud_saves_data_shape check (
    jsonb_typeof(save_data) = 'object'
    and jsonb_typeof(save_data->'collection') = 'array'
  )
);

alter table public.upo_guest_cloud_saves enable row level security;

revoke all on table public.upo_guest_cloud_saves from public, anon, authenticated;
grant select, insert, update, delete on table public.upo_guest_cloud_saves to service_role;

comment on table public.upo_guest_cloud_saves is
  'UPO local-game cloud backups, isolated by Supabase user and app environment; accessed only by the UPO server using its secret key.';

commit;
