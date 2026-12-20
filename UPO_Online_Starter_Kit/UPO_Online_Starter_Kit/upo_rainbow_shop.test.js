'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const html = fs.readFileSync(path.join(root, 'ultimate_pack_opener.html'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const database = JSON.parse(fs.readFileSync(path.join(root, 'upo11_card_database.json'), 'utf8'));
const rainbowMigration = fs.readFileSync(path.join(root, 'upo_rainbow_pack_v1.sql'), 'utf8');

test('Rainbow appears in Pack Shop, not in the six primary pack buttons', () => {
  const start = html.indexOf('<div class="packrow">');
  assert.notEqual(start, -1);
  const end = html.indexOf('</div>', start);
  assert.ok(end > start);
  const primaryPackRow = html.slice(start, end);
  assert.doesNotMatch(primaryPackRow, /data-pack="rainbow"/);
  assert.match(html, /data-shop-rainbow="1"/);
  assert.doesNotMatch(html, /data-shop-select="rainbow"/);
});

test('Rainbow Shop item clearly discloses its fixed ten-card contents', () => {
  assert.match(html, /GÓI ĐẶC BIỆT · 10 THẺ CỐ ĐỊNH · GIÁ ĐƯỢC ADMIN QUẢN LÝ/);
  assert.match(html, /Mỗi lần mua nhận chắc chắn cùng 10 thẻ đã công bố/);
  assert.match(html, /MUA RAINBOW · CHẮC CHẮN 10 THẺ/);
  assert.match(html, /data-shop-rainbow="1"/);
});

test('Rainbow Shop purchase uses the Admin-configured pack price', () => {
  assert.match(html, /money\(pack\.cost\)/);
  assert.match(html, /function applyServerGameEconomy/);
  assert.match(html, /packKeyOverride/);
  assert.match(html, /openPacks\(1,0,false,false,false,'rainbow'\)/);
});

test('Admin rejects Rainbow prices that do not exceed the most expensive themed Premium Pack', () => {
  const start = server.indexOf('function validateEconomySettings(input)');
  const end = server.indexOf('async function adminJson', start);
  assert.notEqual(start, -1);
  assert.ok(end > start);
  const validator = server.slice(start, end);
  assert.match(validator, /maxPremiumPrice/);
  assert.match(validator, /packPrices\.rainbow <= maxPremiumPrice/);
  assert.match(validator, /Giá Rainbow phải cao hơn Premium Pack đắt nhất/);
  assert.match(server, /Giá Rainbow phải cao hơn Premium Pack đắt nhất/);
});

test('New and upgraded installations default Rainbow price to 500 Coins', () => {
  const rainbow = database.packs.find((pack) => pack.key === 'rainbow');
  assert.ok(rainbow);
  assert.equal(rainbow.price_coins, 500);
  assert.match(rainbowMigration, /\{rainbow\}.*'500'::jsonb/);
});
