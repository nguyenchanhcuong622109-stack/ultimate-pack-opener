'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'ultimate_pack_opener.html'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'upo_online_verified_directory_v2.sql'), 'utf8');

test('UPO Online profile and leaderboard read server-verified inventory aggregates', () => {
  const profileStart = server.indexOf("if (req.method === 'GET' && url.pathname === '/api/online/profile')");
  const directoryStart = server.indexOf("if (req.method === 'GET' && (url.pathname === '/api/online/players'");
  assert.ok(profileStart >= 0 && directoryStart > profileStart);

  const profileRoute = server.slice(profileStart, directoryStart);
  assert.match(profileRoute, /verified_total_power,verified_card_count,verified_inventory_updated_at/);

  const routeEnd = server.indexOf("return json(res, 404, { error: 'Không tìm thấy API Online này.' });", directoryStart);
  assert.ok(routeEnd > directoryStart);
  const directoryRoute = server.slice(directoryStart, routeEnd);
  assert.match(directoryRoute, /verified_total_power,verified_card_count,verified_inventory_updated_at/);
  assert.match(directoryRoute, /verified_total_power\.desc,verified_inventory_updated_at\.desc,updated_at\.desc/);
  assert.doesNotMatch(directoryRoute, /order: leaderboard \? 'total_power\.desc/);
});

test('Online directory renders only verified public POWER and card totals', () => {
  assert.match(html, /Number\(item\.verified_total_power\)/);
  assert.match(html, /Number\(item\.verified_card_count\)/);
  assert.match(html, /Bảng xếp hạng dùng tổng POWER và số thẻ do máy chủ tính từ kho Online đã xác minh/);
});

test('Online inventory imports reward receipts idempotently and refreshes after new receipts', () => {
  assert.match(html, /ensureOnlineRewardInventorySync/);
  assert.match(html, /\/api\/online\/inventory\/sync-rewards/);
  assert.match(html, /upo:online-reward-receipts-updated/);
  assert.match(html, /upo:online-inventory-updated/);
  assert.match(html, /id="upoOnlineInventoryCards"/);
  assert.match(html, /id="upoOnlineInventoryPower"/);
});

test('server-authoritative Online pack opening refreshes the Online inventory view', () => {
  assert.match(html, /window\.dispatchEvent\(new Event\('upo:online-inventory-updated'\)\)/);
});

test('verified leaderboard index excludes private profiles and uses trusted aggregate columns', () => {
  assert.match(migration, /verified_total_power desc/);
  assert.match(migration, /verified_inventory_updated_at desc/);
  assert.match(migration, /where is_public = true/);
  assert.doesNotMatch(migration, /total_power desc, updated_at desc/);
});
