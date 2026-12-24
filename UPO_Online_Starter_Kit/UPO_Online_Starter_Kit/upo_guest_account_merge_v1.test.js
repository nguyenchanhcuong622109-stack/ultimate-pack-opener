'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'ultimate_pack_opener.html'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'upo_guest_account_merge_v1.sql'), 'utf8');

test('guest migration route independently verifies source and destination sessions', () => {
  const start = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/guest/migrate')");
  const end = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/guest/link-email')", start);
  assert.ok(start >= 0 && end > start);
  const route = server.slice(start, end);
  assert.match(route, /authenticatedSupabaseUser\(req\)/);
  assert.match(route, /targetUser\.is_anonymous !== false/);
  assert.match(route, /supabaseAuthUser\(guestToken\)/);
  assert.match(route, /guestUser\.is_anonymous !== true/);
  assert.match(route, /p_source_user_id: guestUser\.id/);
  assert.match(route, /p_target_user_id: targetUser\.id/);
  assert.doesNotMatch(route, /body\.source_user_id|body\.guest_user_id/);
  assert.match(route, /rateLimited\(req, 'supabase-guest-migrate-target-v2', 8, 15 \* 60_000, targetUser\.id\)/);
  assert.match(route, /rateLimited\(req, 'supabase-guest-migrate-source-v2', 5, 15 \* 60_000, guestUser\.id\)/);
  assert.match(route, /already_migrated: migration\.already_migrated === true/);
});

test('migration SQL is one-time, transactional, and callable only by service role', () => {
  assert.match(migration, /create table if not exists public\.upo_account_migrations/);
  assert.match(migration, /source_user_id uuid primary key/);
  assert.match(migration, /target_user_id uuid not null unique/);
  assert.match(migration, /create or replace function public\.upo_merge_anonymous_account_v1/);
  assert.match(migration, /security definer\s+set search_path = ''/i);
  assert.match(migration, /from auth\.users/);
  assert.match(migration, /source_is_anonymous is distinct from true/);
  assert.match(migration, /target_is_anonymous is distinct from false/);
  assert.match(migration, /revoke all on function public\.upo_merge_anonymous_account_v1\(uuid, uuid\) from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.upo_merge_anonymous_account_v1\(uuid, uuid\) to service_role/);
  assert.match(migration, /begin;/i);
  assert.match(migration, /commit;/i);
  assert.doesNotMatch(migration, /delete from auth\.users/i);
});

test('merge preserves durable Online inventory, wallet, claims, missions, and cloud-save source backup', () => {
  for (const token of [
    'public.wallets',
    'public.upo_online_cards',
    'public.upo_online_pack_state',
    'public.upo_online_pack_transactions',
    'public.upo_online_transactions',
    'public.upo_online_profiles',
    'public.gift_claims',
    'public.redeem_code_claims',
    'public.player_cards',
    'public.player_reward_receipts',
    'public.upo_server_event_claims',
    'public.upo_mission_claims',
    'public.upo_mission_activity_events',
    'public.upo_mission_progress',
    'public.upo_guest_cloud_saves'
  ]) assert.ok(migration.includes(token), 'missing merge for ' + token);

  assert.match(migration, /coins = least\(public\.wallets\.coins::numeric \+ excluded\.coins::numeric/);
  assert.match(migration, /pity_legendary = greatest/);
  assert.match(migration, /on conflict \(user_id, environment\) do nothing/);
  assert.match(migration, /source_cloud_save_retained', true/);
  assert.match(migration, /perform public\.upo_refresh_online_profile\(p_target_user_id\)/);
  assert.doesNotMatch(migration, /delete from public\.upo_guest_cloud_saves/);
});

test('guest UI signs into the existing account and keeps the guest session until merge succeeds', () => {
  assert.match(html, /id="playerGuestMergeEmail"/);
  assert.match(html, /id="playerGuestMergePassword"/);
  assert.match(html, /id="playerGuestMergeButton"/);
  assert.match(html, /async function playerMigrateGuestToExistingAccount\(\)/);
  const start = html.indexOf('async function playerMigrateGuestToExistingAccount()');
  const end = html.indexOf('async function playerRefreshCurrentSession()', start);
  assert.ok(start >= 0 && end > start);
  const flow = html.slice(start, end);
  const mergeCheck = flow.indexOf('if(!migrationResponse.ok||!migration.ok)');
  const sessionSwitch = flow.indexOf('writePlayerSession({...targetSession');
  assert.ok(mergeCheck >= 0 && sessionSwitch > mergeCheck);
  assert.match(flow, /guest_access_token:guestSession\.access_token/);
  assert.match(html, /playerGuestMergeButton'\)\.addEventListener\('click',playerMigrateGuestToExistingAccount\)/);
});
