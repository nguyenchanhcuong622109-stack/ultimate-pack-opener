'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'ultimate_pack_opener.html'), 'utf8');

test('guest email linking updates the existing anonymous identity instead of creating another user', () => {
  const start = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/guest/link-email')");
  const end = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/login')", start);
  assert.ok(start >= 0 && end > start, 'guest identity route should exist before regular login');

  const route = server.slice(start, end);
  assert.match(route, /authenticatedSupabaseUser\(req\)/);
  assert.match(route, /user\.is_anonymous !== true/);
  assert.match(route, /new URL\('\/auth\/v1\/user', SUPABASE_URL\)/);
  assert.match(route, /method: 'PUT'/);
  assert.match(route, /JSON\.stringify\(\{ email \}\)/);
  assert.match(route, /searchParams\.set\('redirect_to', redirectTo\)/);
  assert.doesNotMatch(route, /auth\/v1\/signup/);
});

test('session refresh exposes the authoritative anonymous flag needed after email confirmation', () => {
  const start = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/refresh')");
  const end = server.indexOf("if (req.method === 'POST' && url.pathname === '/api/auth/logout')", start);
  assert.ok(start >= 0 && end > start);
  const route = server.slice(start, end);
  assert.match(route, /is_anonymous: session\.user\.is_anonymous === true/);
});

test('guest account upgrade UI confirms email, then sets password without signing up a second user', () => {
  assert.match(html, /id="playerGuestAccountUpgrade"/);
  assert.match(html, /id="playerGuestLinkEmail"/);
  assert.match(html, /id="playerGuestLinkEmailButton"/);
  assert.match(html, /id="playerGuestLinkCheckButton"/);
  assert.match(html, /id="playerGuestLinkPasswordPanel"/);
  assert.match(html, /id="playerGuestLinkFinishButton"/);
  assert.match(html, /async function playerRefreshCurrentSession\(\)/);
  assert.match(html, /async function playerStartGuestEmailLink\(\)/);
  assert.match(html, /async function playerCheckGuestEmailVerification\(\)/);
  assert.match(html, /async function playerFinishGuestEmailLink\(\)/);
  assert.match(html, /playerApiRequest\('\/api\/auth\/guest\/link-email'/);
  assert.match(html, /playerApiRequest\('\/api\/auth\/password\/update'/);
  assert.match(html, /writePlayerSession\(\{\.\.\.session,user:permanentUser,is_guest:false\}\)/);
  assert.match(html, /fields\.hidden=logged\|\|recovering/);
});

test('guest session remains in guest storage until password creation is complete', () => {
  const start = html.indexOf('async function playerRefreshCurrentSession()');
  const end = html.indexOf('async function playerStartGuestEmailLink()', start);
  assert.ok(start >= 0 && end > start);
  const refresh = html.slice(start, end);
  assert.match(refresh, /const next=\{\.\.\.session,\.\.\.data,user,is_guest:true\}/);
  assert.match(html, /playerGuestLinkEmailButton'\)\.addEventListener\('click',playerStartGuestEmailLink\)/);
  assert.match(html, /playerGuestLinkCheckButton'\)\.addEventListener\('click',playerCheckGuestEmailVerification\)/);
  assert.match(html, /playerGuestLinkFinishButton'\)\.addEventListener\('click',playerFinishGuestEmailLink\)/);
});
