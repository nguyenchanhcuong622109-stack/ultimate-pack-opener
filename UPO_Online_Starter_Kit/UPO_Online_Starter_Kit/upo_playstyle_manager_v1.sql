-- UPO Playstyle Manager V1
-- Additive Admin configuration only. Combat effects are not applied by this migration.
-- Each individual card must have POWER >= 400 to receive a Playstyle effect.

begin;

create table if not exists public.upo_playstyle_settings (
  environment text not null check (environment in ('production','preview')),
  playstyle_key text not null check (playstyle_key in ('speed','aggressive','defensive','balanced','control','synergy')),
  title text not null check (char_length(title) between 1 and 60),
  description text not null default '' check (char_length(description) <= 300),
  is_enabled boolean not null default true,
  min_card_power integer not null default 400 check (min_card_power = 400),
  stat_modifiers jsonb not null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (environment, playstyle_key),
  check (jsonb_typeof(stat_modifiers) = 'object')
);

create index if not exists upo_playstyle_settings_environment_enabled_idx
  on public.upo_playstyle_settings(environment, is_enabled, playstyle_key);

insert into public.upo_playstyle_settings
  (environment, playstyle_key, title, description, is_enabled, min_card_power, stat_modifiers)
values
  ('production','speed','Speed – Tốc độ','Ưu tiên tốc độ hành động; đánh đổi một phần phòng thủ.',true,400,'{"speed":12,"defense":-5}'::jsonb),
  ('production','aggressive','Aggressive – Tấn công','Tăng sức tấn công và áp lực; giảm nhẹ khả năng phòng thủ.',true,400,'{"attack":10,"defense":-5}'::jsonb),
  ('production','defensive','Defensive – Phòng thủ','Tăng khả năng phòng thủ; giảm nhẹ tốc độ.',true,400,'{"defense":10,"speed":-5}'::jsonb),
  ('production','balanced','Balanced – Cân bằng','Phân bổ mức tăng nhỏ và đồng đều cho nhiều chỉ số.',true,400,'{"attack":3,"defense":3,"speed":3,"control":3}'::jsonb),
  ('production','control','Control – Kiểm soát','Tăng khả năng kiểm soát nhịp trận đấu; giảm nhẹ tốc độ.',true,400,'{"control":10,"speed":-5}'::jsonb),
  ('production','synergy','Synergy – Đồng bộ','Tăng hiệu quả phối hợp kỹ năng; đánh đổi một phần sức tấn công.',true,400,'{"synergy":10,"attack":-3}'::jsonb),
  ('preview','speed','Speed – Tốc độ','Ưu tiên tốc độ hành động; đánh đổi một phần phòng thủ.',true,400,'{"speed":12,"defense":-5}'::jsonb),
  ('preview','aggressive','Aggressive – Tấn công','Tăng sức tấn công và áp lực; giảm nhẹ khả năng phòng thủ.',true,400,'{"attack":10,"defense":-5}'::jsonb),
  ('preview','defensive','Defensive – Phòng thủ','Tăng khả năng phòng thủ; giảm nhẹ tốc độ.',true,400,'{"defense":10,"speed":-5}'::jsonb),
  ('preview','balanced','Balanced – Cân bằng','Phân bổ mức tăng nhỏ và đồng đều cho nhiều chỉ số.',true,400,'{"attack":3,"defense":3,"speed":3,"control":3}'::jsonb),
  ('preview','control','Control – Kiểm soát','Tăng khả năng kiểm soát nhịp trận đấu; giảm nhẹ tốc độ.',true,400,'{"control":10,"speed":-5}'::jsonb),
  ('preview','synergy','Synergy – Đồng bộ','Tăng hiệu quả phối hợp kỹ năng; đánh đổi một phần sức tấn công.',true,400,'{"synergy":10,"attack":-3}'::jsonb)
on conflict (environment, playstyle_key) do nothing;

alter table public.upo_playstyle_settings enable row level security;
revoke all on table public.upo_playstyle_settings from anon, authenticated;
grant select, insert, update, delete on table public.upo_playstyle_settings to service_role;

notify pgrst, 'reload schema';
commit;
