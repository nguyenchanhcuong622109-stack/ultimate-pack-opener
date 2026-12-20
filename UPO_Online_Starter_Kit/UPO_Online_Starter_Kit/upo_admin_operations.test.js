'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeOperations } = require('./upo_admin_operations');

function makeHarness(overrides = {}) {
  const calls = [];
  const playstyles = overrides.playstyles || [{ environment: 'production', playstyle_key: 'speed', title: 'Speed – Tốc độ', description: 'Ưu tiên tốc độ.', is_enabled: true, min_card_power: 400, stat_modifiers: { speed: 12, defense: -5 } }];
  const controls = {
    configured: true,
    environment: 'production',
    maintenance_enabled: false,
    maintenance_message: 'Maintenance',
    feature_flags: { online: true, pvp: true, coop: true, trading: true, tournaments: true },
    ...overrides.controls
  };
  const json = (res, status, data) => {
    res.statusCode = status;
    res.data = data;
    return data;
  };
  const deps = {
    json,
    adminJson: async (req, res, handler) => {
      try { return await handler({ id: 'admin-test' }, 'owner'); }
      catch (error) { return json(res, error.status || 500, { error: error.message }); }
    },
    adminAudit: async (...args) => { calls.push({ type: 'audit', args }); },
    supabaseRestRequest: async (table, query = {}, options = {}) => {
      calls.push({ type: 'db', table, query, options });
      if (table === 'upo_server_controls') return [{ ...controls }];
      if (table === 'upo_playstyle_settings') {
        if (options.method === 'PATCH') {
          const key = String(query.playstyle_key || '').replace(/^eq\\./, '');
          const item = playstyles.find(row => row.playstyle_key === key && row.environment === 'production');
          if (!item) return [];
          Object.assign(item, options.body);
          return [item];
        }
        return playstyles;
      }
      if (table === 'upo_server_missions' && options.method === 'POST') {
        return [{ id: 'b8ac1ca9-7db8-40b5-b3b3-47b317ae2021', ...options.body }];
      }
      if (table === 'upo_server_missions') return [];
      if (table === 'upo_server_seasons') return [];
      if (table === 'rpc/upo_record_mission_activity_v1') return { ok: true };
      if (table === 'rpc/upo_claim_mission_v1') return { ok: true, claim_id: 'claim-test', rewards: { coins: 25 } };
      return [];
    },
    authenticatedSupabaseUser: async () => ({ id: '5e6f3dd7-3db7-47c7-a3de-ef11e13b0d90', email: 'player@example.test' }),
    readBody: async req => req.body || {},
    cleanText: (value, max, fallback = '') => String(value ?? fallback).trim().slice(0, max),
    adminDate: value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null,
    environment: 'production',
    ...overrides.deps
  };
  return { operations: makeOperations(deps), calls, controls, json };
}

test('feature toggle blocks the selected game API without affecting Admin routes', async () => {
  const h = makeHarness({ controls: { feature_flags: { online: true, pvp: false, coop: true, trading: true, tournaments: true } } });
  const res = {};
  const blocked = await h.operations.guard({ method: 'POST' }, res, new URL('https://upo.test/api/rooms'));
  assert.equal(blocked, true);
  assert.equal(res.statusCode, 503);
  assert.equal(res.data.code, 'feature_disabled');

  const adminRes = {};
  const adminPassed = await h.operations.guard({ method: 'POST' }, adminRes, new URL('https://upo.test/api/admin/missions'));
  assert.equal(adminPassed, false);
  assert.equal(adminRes.statusCode, undefined);
});

test('global maintenance blocks player mutations but keeps authentication and Admin available', async () => {
  const h = makeHarness({ controls: { maintenance_enabled: true, maintenance_message: 'UPO đang bảo trì.' } });
  const playerRes = {};
  const blocked = await h.operations.guard({ method: 'POST' }, playerRes, new URL('https://upo.test/api/player/events/claim'));
  assert.equal(blocked, true);
  assert.equal(playerRes.statusCode, 503);
  assert.equal(playerRes.data.code, 'maintenance_mode');

  const authRes = {};
  assert.equal(await h.operations.guard({ method: 'POST' }, authRes, new URL('https://upo.test/api/auth/login')), false);
  const adminRes = {};
  assert.equal(await h.operations.guard({ method: 'POST' }, adminRes, new URL('https://upo.test/api/admin/server-controls')), false);
});

test('public server status exposes only maintenance state and feature flags', async () => {
  const h = makeHarness({ controls: { maintenance_enabled: true } });
  const res = {};
  const handled = await h.operations.guard({ method: 'GET' }, res, new URL('https://upo.test/api/server/status'));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.data.maintenance_enabled, true);
  assert.equal(res.data.environment, undefined);
});

test('mission creation stores only fixed currency rewards and validates activity', async () => {
  const h = makeHarness();
  const body = {
    title: 'Tiến hóa một thẻ Online',
    description: 'Nhiệm vụ thử',
    activity_key: 'evolve_card',
    cadence: 'daily',
    target_count: 1,
    rewards: { coins: 100, diamonds: 2, premium_tickets: 1, card: { card_id: 'ABC-001' }, chance: 50 },
    starts_at: '2026-12-20T00:00:00+07:00',
    ends_at: '2026-12-21T00:00:00+07:00',
    publish: true
  };
  const req = { method: 'POST', body };
  const res = {};
  const handled = await h.operations.handle(req, res, new URL('https://upo.test/api/admin/missions'));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 201);
  const insert = h.calls.find(call => call.table === 'upo_server_missions' && call.options.method === 'POST');
  assert.deepEqual(insert.options.body.rewards, { coins: 100, diamonds: 2, premium_tickets: 1 });
  assert.equal(insert.options.body.activity_key, 'evolve_card');
});

test('player mission claim uses the authenticated player identity', async () => {
  const h = makeHarness();
  const req = { method: 'POST', body: {} };
  const res = {};
  const handled = await h.operations.handle(req, res, new URL('https://upo.test/api/player/missions/b8ac1ca9-7db8-40b5-b3b3-47b317ae2021/claim'));
  assert.ok(handled);
  assert.equal(res.statusCode, 200);
  const rpc = h.calls.find(call => call.table === 'rpc/upo_claim_mission_v1');
  assert.equal(rpc.options.body.p_user_id, '5e6f3dd7-3db7-47c7-a3de-ef11e13b0d90');
  assert.equal(rpc.options.body.p_environment, 'production');
});

test('Playstyle Admin list is served through the authenticated Admin handler', async () => {
  const h = makeHarness();
  const res = {};
  const handled = await h.operations.handle({ method: 'GET' }, res, new URL('https://upo.test/api/admin/playstyles'));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.data.items[0].playstyle_key, 'speed');
  assert.equal(res.data.items[0].min_card_power, 400);
  assert.equal(h.calls.some(call => call.table === 'upo_playstyle_settings'), true);
});

test('Playstyle update validates bounded modifiers and keeps the 400 POWER threshold locked', async () => {
  const h = makeHarness();
  const res = {};
  const handled = await h.operations.handle({
    method: 'PATCH',
    body: {
      is_enabled: false,
      description: 'Ưu tiên tốc độ hành động.',
      stat_modifiers: { speed: 15, defense: -6 },
      min_card_power: 100
    }
  }, res, new URL('https://upo.test/api/admin/playstyles/speed'));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  const row = res.data.item;
  assert.equal(row.is_enabled, false);
  assert.equal(row.min_card_power, 400);
  assert.deepEqual(row.stat_modifiers, { speed: 15, defense: -6 });
  assert.equal(h.calls.some(call => call.type === 'audit' && call.args[1] === 'playstyle.update'), true);
});

test('Playstyle rejects out-of-range or unknown stat modifiers', async () => {
  const h = makeHarness();
  const res = {};
  await h.operations.handle({
    method: 'PATCH',
    body: { stat_modifiers: { speed: 60, unknown_stat: 5 } }
  }, res, new URL('https://upo.test/api/admin/playstyles/speed'));
  assert.equal(res.statusCode, 400);
  assert.equal(h.calls.some(call => call.table === 'upo_playstyle_settings' && call.options.method === 'PATCH'), false);
});

test('maintenance guard runs before mission claim handlers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const guardIndex = server.indexOf('if (await adminOperations.guard(req, res, url)) return;');
  const handlerIndex = server.indexOf('if (await adminOperations.handle(req, res, url)) return;');
  assert.ok(guardIndex >= 0 && handlerIndex > guardIndex, 'maintenance guard must precede player mutation handlers');
});

test('Admin Operations inline browser script parses successfully', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const panel = fs.readFileSync(require('node:path').join(__dirname, 'upo_admin_operations_panel.html'), 'utf8');
  const scripts = [...panel.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0, 'Operations panel should contain its controller script');
  for (const [index, match] of scripts.entries()) {
    assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'upo_admin_operations_panel_' + index + '.js' }));
  }
});

test('Admin page adds all three operations panels without replacing legacy sections', () => {
  const h = makeHarness();
  const html = h.operations.renderAdminOperationsPage('<nav></nav><main><section id="eventsPanel">legacy events</section></main>');
  assert.match(html, /Mission & Quest Manager/);
  assert.match(html, /Server Control Center/);
  assert.match(html, /Event & Season Manager/);
  assert.match(html, /legacy events/);
});
