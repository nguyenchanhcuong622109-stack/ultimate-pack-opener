-- UPO Online Verified Directory V2
-- Index the server-calculated inventory aggregates used by the public leaderboard.
-- Existing legacy total_power/card_count fields remain untouched and are no longer used for ranking.

begin;

create index if not exists upo_online_profiles_verified_power_idx
  on public.upo_online_profiles (
    verified_total_power desc,
    verified_inventory_updated_at desc,
    updated_at desc
  )
  where is_public = true;

comment on index public.upo_online_profiles_verified_power_idx is
  'Supports UPO Online leaderboard ordering by server-verified Online inventory POWER.';

commit;
