'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVITY_KEYS = new Set(['daily_login', 'evolve_card', 'event_claim']);
const CADENCES = new Set(['daily', 'weekly', 'season', 'one_time']);
const FEATURE_KEYS = ['online', 'pvp', 'coop', 'trading', 'tournaments'];
const DEFAULT_MESSAGE = 'Máy chủ đang bảo trì. Vui lòng quay lại sau.';
const PLAYSTYLE_KEYS = new Set(['speed', 'aggressive', 'defensive', 'balanced', 'control', 'synergy']);
const PLAYSTYLE_STATS = new Set(['attack', 'defense', 'speed', 'control', 'synergy']);

function sanitizePlaystyleModifiers(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Cấu hình chỉ số Playstyle không hợp lệ.'), { status: 400 });
  }
  const entries = Object.entries(input);
  if (!entries.length || entries.length > PLAYSTYLE_STATS.size ||
      entries.some(([key, value]) => !PLAYSTYLE_STATS.has(key) ||
        !Number.isInteger(value) || value < -25 || value > 25) ||
      !entries.some(([, value]) => value > 0)) {
    throw Object.assign(new Error('Mỗi Playstyle cần ít nhất một chỉ số tăng; giá trị phải là số nguyên từ -25% đến +25%.'), { status: 400 });
  }
  return Object.fromEntries(entries);
}


function vietnamDateParts(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(value);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function periodKey(cadence, seasonId, now = new Date()) {
  if (cadence === 'one_time') return 'once';
  if (cadence === 'season') return String(seasonId || 'no-season');
  const p = vietnamDateParts(now);
  const date = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)));
  if (cadence === 'weekly') {
    const mondayOffset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - mondayOffset);
  }
  return date.toISOString().slice(0, 10);
}

function safeFlags(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return Object.fromEntries(FEATURE_KEYS.map(key => [key, source[key] !== false]));
}

function makeOperations(deps) {
  const { json, adminJson, adminAudit, supabaseRestRequest, authenticatedSupabaseUser,
    readBody, cleanText, adminDate, environment } = deps;
  let controlsCache = null;
  let controlsCacheAt = 0;
  const panelPath = path.join(__dirname, 'upo_admin_operations_panel.html');
  const panelHtml = fs.readFileSync(panelPath, 'utf8');

  async function loadControls(force = false) {
    if (!force && controlsCache && Date.now() - controlsCacheAt < 5000) return controlsCache;
    try {
      const rows = await supabaseRestRequest('upo_server_controls', {
        select: 'environment,maintenance_enabled,maintenance_message,feature_flags,updated_at',
        environment: 'eq.' + environment, limit: '1'
      });
      const row = Array.isArray(rows) ? rows[0] : null;
      controlsCache = {
        configured: !!row, environment,
        maintenance_enabled: row ? row.maintenance_enabled === true : false,
        maintenance_message: cleanText(row && row.maintenance_message, 500, DEFAULT_MESSAGE),
        feature_flags: safeFlags(row && row.feature_flags),
        updated_at: row && row.updated_at || null
      };
    } catch (error) {
      controlsCache = {
        configured: false, environment, maintenance_enabled: false,
        maintenance_message: DEFAULT_MESSAGE,
        feature_flags: { online: true, pvp: true, coop: true, trading: true, tournaments: true },
        updated_at: null, warning: error.message
      };
    }
    controlsCacheAt = Date.now();
    return controlsCache;
  }

  async function recordActivity(userId, activity, idempotencyKey) {
    if (!userId || !ACTIVITY_KEYS.has(activity) || !idempotencyKey) return null;
    return supabaseRestRequest('rpc/upo_record_mission_activity_v1', {}, {
      method: 'POST',
      body: {
        p_user_id: userId, p_activity: activity,
        p_idempotency_key: String(idempotencyKey).slice(0, 160),
        p_environment: environment
      }
    });
  }

  function missionRewards(body) {
    const source = body && body.rewards && typeof body.rewards === 'object' ? body.rewards : body || {};
    const coins = Number(source.coins ?? 0);
    const diamonds = Number(source.diamonds ?? 0);
    const tickets = Number(source.premium_tickets ?? 0);
    if (!Number.isSafeInteger(coins) || coins < 0 || coins > 999999999999999 ||
        !Number.isSafeInteger(diamonds) || diamonds < 0 || diamonds > 999999999999999 ||
        !Number.isSafeInteger(tickets) || tickets < 0 || tickets > 999999999) {
      throw Object.assign(new Error('Phần thưởng nhiệm vụ phải là số nguyên không âm hợp lệ.'), { status: 400 });
    }
    if (coins + diamonds + tickets < 1) {
      throw Object.assign(new Error('Nhiệm vụ cần có ít nhất một loại phần thưởng cố định.'), { status: 400 });
    }
    return { coins, diamonds, premium_tickets: tickets };
  }

  async function validateSeasonId(seasonId) {
    if (!seasonId) return null;
    if (!UUID_RE.test(String(seasonId))) throw Object.assign(new Error('Season ID không hợp lệ.'), { status: 400 });
    const rows = await supabaseRestRequest('upo_server_seasons', {
      select: 'id', id: 'eq.' + seasonId, environment: 'eq.' + environment, limit: '1'
    });
    if (!Array.isArray(rows) || !rows[0]) {
      throw Object.assign(new Error('Không tìm thấy Season trong môi trường hiện tại.'), { status: 400 });
    }
    return rows[0].id;
  }

  function scheduleFields(body, descriptionLimit = 2000) {
    const title = cleanText(body.title, 100);
    const description = cleanText(body.description ?? body.body, descriptionLimit);
    const starts_at = adminDate(body.starts_at, null, 'bắt đầu');
    const ends_at = adminDate(body.ends_at, null, 'kết thúc');
    if (!title || !starts_at || !ends_at || new Date(ends_at) <= new Date(starts_at)) {
      throw Object.assign(new Error('Cần có tên, giờ bắt đầu và giờ kết thúc hợp lệ.'), { status: 400 });
    }
    return { title, description, starts_at, ends_at };
  }

  async function handlePlaystyles(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/admin/playstyles') {
      await adminJson(req, res, async () => {
        const items = await supabaseRestRequest('upo_playstyle_settings', {
          select: 'environment,playstyle_key,title,description,is_enabled,min_card_power,stat_modifiers,updated_at',
          environment: 'eq.' + environment, order: 'playstyle_key.asc', limit: '20'
        });
        if (!Array.isArray(items) || !items.length) {
          return json(res, 503, { ok: false, error: 'Chưa cài cấu hình Playstyle. Hãy áp dụng migration upo_playstyle_manager_v1.' });
        }
        return json(res, 200, { ok: true, environment, items });
      });
      return true;
    }

    const edit = url.pathname.match(/^\/api\/admin\/playstyles\/([a-z_]+)$/);
    if (req.method === 'PATCH' && edit) {
      if (!PLAYSTYLE_KEYS.has(edit[1])) {
        json(res, 404, { error: 'Không tìm thấy Playstyle.' });
        return true;
      }
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const patch = {};
        if (Object.prototype.hasOwnProperty.call(body, 'is_enabled')) {
          if (typeof body.is_enabled !== 'boolean') {
            throw Object.assign(new Error('Trạng thái Playstyle phải là bật hoặc tắt.'), { status: 400 });
          }
          patch.is_enabled = body.is_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'description')) {
          if (typeof body.description !== 'string') {
            throw Object.assign(new Error('Mô tả Playstyle không hợp lệ.'), { status: 400 });
          }
          patch.description = cleanText(body.description, 300);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'stat_modifiers')) {
          patch.stat_modifiers = sanitizePlaystyleModifiers(body.stat_modifiers);
        }
        if (!Object.keys(patch).length) {
          throw Object.assign(new Error('Không có thay đổi để lưu.'), { status: 400 });
        }
        patch.updated_by = user.id;
        patch.updated_at = new Date().toISOString();
        const rows = await supabaseRestRequest('upo_playstyle_settings', {
          environment: 'eq.' + environment, playstyle_key: 'eq.' + edit[1]
        }, {
          method: 'PATCH', prefer: 'return=representation', body: patch
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        if (!item) return json(res, 404, { error: 'Không tìm thấy cấu hình Playstyle trong môi trường hiện tại.' });
        await adminAudit(user.id, 'playstyle.update', 'playstyle', edit[1], {
          environment, changes: patch
        });
        return json(res, 200, { ok: true, item });
      });
      return true;
    }
    return false;
  }

  async function handleSeasons(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/admin/seasons') {
      await adminJson(req, res, async () => {
        const items = await supabaseRestRequest('upo_server_seasons', {
          select: 'id,environment,title,description,theme_key,starts_at,ends_at,is_published,created_at,updated_at',
          environment: 'eq.' + environment, order: 'starts_at.desc', limit: '100'
        });
        return json(res, 200, { ok: true, environment, items: items || [] });
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/seasons') {
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const fields = scheduleFields(body);
        const theme_key = cleanText(body.theme_key, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
        const rows = await supabaseRestRequest('upo_server_seasons', {}, {
          method: 'POST', prefer: 'return=representation',
          body: { ...fields, environment, theme_key, is_published: body.publish === true, created_by: user.id }
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        await adminAudit(user.id, 'season.create', 'server_season', item && item.id, {
          title: fields.title, starts_at: fields.starts_at, ends_at: fields.ends_at
        });
        return json(res, 201, { ok: true, item });
      });
      return true;
    }
    const edit = url.pathname.match(/^\/api\/admin\/seasons\/([0-9a-f-]{36})$/i);
    if (req.method === 'PATCH' && edit) {
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const fields = scheduleFields(body);
        const theme_key = cleanText(body.theme_key, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
        const rows = await supabaseRestRequest('upo_server_seasons', {
          id: 'eq.' + edit[1], environment: 'eq.' + environment
        }, {
          method: 'PATCH', prefer: 'return=representation',
          body: { ...fields, theme_key, updated_at: new Date().toISOString() }
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        if (!item) return json(res, 404, { error: 'Không tìm thấy Season.' });
        await adminAudit(user.id, 'season.update', 'server_season', item.id, { title: item.title });
        return json(res, 200, { ok: true, item });
      });
      return true;
    }
    const publish = url.pathname.match(/^\/api\/admin\/seasons\/([0-9a-f-]{36})\/publish$/i);
    if (req.method === 'PATCH' && publish) {
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const rows = await supabaseRestRequest('upo_server_seasons', {
          id: 'eq.' + publish[1], environment: 'eq.' + environment
        }, {
          method: 'PATCH', prefer: 'return=representation',
          body: { is_published: body.active === true, updated_at: new Date().toISOString() }
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        if (!item) return json(res, 404, { error: 'Không tìm thấy Season.' });
        await adminAudit(user.id, body.active === true ? 'season.publish' : 'season.pause', 'server_season', item.id, { title: item.title });
        return json(res, 200, { ok: true, item });
      });
      return true;
    }
    return false;
  }

  async function handleMissions(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/admin/missions') {
      await adminJson(req, res, async () => {
        const [items, seasons] = await Promise.all([
          supabaseRestRequest('upo_server_missions', {
            select: 'id,environment,season_id,title,description,activity_key,cadence,target_count,rewards,starts_at,ends_at,is_published,created_at,updated_at',
            environment: 'eq.' + environment, order: 'created_at.desc', limit: '100'
          }),
          supabaseRestRequest('upo_server_seasons', {
            select: 'id,title,is_published,starts_at,ends_at',
            environment: 'eq.' + environment, order: 'starts_at.desc', limit: '100'
          })
        ]);
        return json(res, 200, { ok: true, environment, items: items || [], seasons: seasons || [] });
      });
      return true;
    }

    const createOrEdit = async (user, body, missionId = null) => {
      const fields = scheduleFields(body, 1000);
      const activity_key = String(body.activity_key || '');
      const cadence = String(body.cadence || '');
      const target_count = Number(body.target_count || 1);
      if (!ACTIVITY_KEYS.has(activity_key) || !CADENCES.has(cadence)) {
        throw Object.assign(new Error('Loại hoặc chu kỳ nhiệm vụ không hợp lệ.'), { status: 400 });
      }
      if (!Number.isInteger(target_count) || target_count < 1 || target_count > 1000) {
        throw Object.assign(new Error('Mục tiêu phải từ 1 đến 1.000.'), { status: 400 });
      }
      const season_id = await validateSeasonId(body.season_id || null);
      if (cadence === 'season' && !season_id) {
        throw Object.assign(new Error('Nhiệm vụ theo Season cần chọn Season.'), { status: 400 });
      }
      const rewards = missionRewards(body);
      const payload = {
        ...fields, environment, season_id, activity_key, cadence, target_count, rewards,
        ...(missionId ? { updated_at: new Date().toISOString() } :
          { is_published: body.publish === true, created_by: user.id })
      };
      const rows = await supabaseRestRequest('upo_server_missions',
        missionId ? { id: 'eq.' + missionId, environment: 'eq.' + environment } : {},
        { method: missionId ? 'PATCH' : 'POST', prefer: 'return=representation', body: payload });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (missionId && !item) return null;
      await adminAudit(user.id, missionId ? 'mission.update' : 'mission.create', 'server_mission',
        item && item.id, { title: fields.title, activity_key, cadence, target_count, rewards });
      return item;
    };

    if (req.method === 'POST' && url.pathname === '/api/admin/missions') {
      await adminJson(req, res, async user => {
        const item = await createOrEdit(user, await readBody(req));
        return json(res, 201, { ok: true, item });
      });
      return true;
    }
    const edit = url.pathname.match(/^\/api\/admin\/missions\/([0-9a-f-]{36})$/i);
    if (req.method === 'PATCH' && edit) {
      await adminJson(req, res, async user => {
        const item = await createOrEdit(user, await readBody(req), edit[1]);
        if (!item) return json(res, 404, { error: 'Không tìm thấy nhiệm vụ.' });
        return json(res, 200, { ok: true, item });
      });
      return true;
    }
    const publish = url.pathname.match(/^\/api\/admin\/missions\/([0-9a-f-]{36})\/publish$/i);
    if (req.method === 'PATCH' && publish) {
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const rows = await supabaseRestRequest('upo_server_missions', {
          id: 'eq.' + publish[1], environment: 'eq.' + environment
        }, {
          method: 'PATCH', prefer: 'return=representation',
          body: { is_published: body.active === true, updated_at: new Date().toISOString() }
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        if (!item) return json(res, 404, { error: 'Không tìm thấy nhiệm vụ.' });
        await adminAudit(user.id, body.active === true ? 'mission.publish' : 'mission.pause', 'server_mission', item.id, { title: item.title });
        return json(res, 200, { ok: true, item });
      });
      return true;
    }
    return false;
  }

  async function handlePlayerMissions(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/player/missions') {
      try {
        const user = await authenticatedSupabaseUser(req);
        try {
          await recordActivity(user.id, 'daily_login', 'daily-login:' + periodKey('daily'));
        } catch (error) {
          console.warn('[UPO Missions] Daily login progress not recorded:', error.message);
        }
        const now = new Date().toISOString();
        const [missionRows, progressRows, claimRows, seasons] = await Promise.all([
          supabaseRestRequest('upo_server_missions', {
            select: 'id,season_id,title,description,activity_key,cadence,target_count,rewards,starts_at,ends_at',
            environment: 'eq.' + environment, is_published: 'eq.true',
            starts_at: 'lte.' + now, ends_at: 'gt.' + now, order: 'starts_at.asc', limit: '100'
          }),
          supabaseRestRequest('upo_mission_progress', {
            select: 'mission_id,period_key,progress', player_id: 'eq.' + user.id, limit: '1000'
          }),
          supabaseRestRequest('upo_mission_claims', {
            select: 'mission_id,period_key,id', player_id: 'eq.' + user.id, limit: '1000'
          }),
          supabaseRestRequest('upo_server_seasons', {
            select: 'id,title,starts_at,ends_at',
            environment: 'eq.' + environment, is_published: 'eq.true',
            starts_at: 'lte.' + now, ends_at: 'gt.' + now, limit: '100'
          })
        ]);
        const seasonMap = new Map((seasons || []).map(row => [row.id, row]));
        const progressMap = new Map((progressRows || []).map(row => [row.mission_id + '|' + row.period_key, Number(row.progress) || 0]));
        const claimedMap = new Set((claimRows || []).map(row => [row.mission_id, row.period_key].join('|')));
        const items = (missionRows || []).filter(row => row.cadence !== 'season' || seasonMap.has(row.season_id)).map(row => {
          const key = periodKey(row.cadence, row.season_id);
          const progress = Math.min(Number(row.target_count) || 1, progressMap.get(row.id + '|' + key) || 0);
          const claimed = claimedMap.has(row.id + '|' + key);
          return { ...row, period_key: key, progress, claimed,
            can_claim: progress >= Number(row.target_count) && !claimed,
            season: row.season_id ? seasonMap.get(row.season_id) || null : null };
        });
        return json(res, 200, { ok: true, items, server_time: now, timezone: 'Asia/Ho_Chi_Minh' });
      } catch (error) {
        return json(res, error.status || 500, { error: error.message || 'Không thể tải nhiệm vụ máy chủ.' });
      }
    }
    const claim = url.pathname.match(/^\/api\/player\/missions\/([0-9a-f-]{36})\/claim$/i);
    if (req.method === 'POST' && claim) {
      try {
        const user = await authenticatedSupabaseUser(req);
        const result = await supabaseRestRequest('rpc/upo_claim_mission_v1', {}, {
          method: 'POST',
          body: { p_user_id: user.id, p_mission_id: claim[1], p_environment: environment }
        });
        if (!result || result.ok !== true) {
          const code = result && result.error || 'mission_unavailable';
          const message = code === 'already_claimed' ? 'Bạn đã nhận nhiệm vụ này trong chu kỳ hiện tại.' :
            code === 'not_completed' ? 'Nhiệm vụ chưa hoàn thành.' :
            code === 'season_unavailable' ? 'Season đã đóng hoặc chưa được phát hành.' :
            'Nhiệm vụ chưa mở, đã kết thúc hoặc không còn khả dụng.';
          return json(res, 409, { ok: false, code, error: message });
        }
        return json(res, 200, { ok: true, claim: result });
      } catch (error) {
        return json(res, error.status || 500, { error: error.message || 'Không thể nhận thưởng nhiệm vụ.' });
      }
    }
    return false;
  }

  async function handle(req, res, url) {
    if (await handlePlaystyles(req, res, url)) return true;
    if (await handleSeasons(req, res, url)) return true;
    if (await handleMissions(req, res, url)) return true;
    if (req.method === 'GET' && url.pathname === '/api/admin/server-controls') {
      await adminJson(req, res, async () => {
        const controls = await loadControls(true);
        return json(res, controls.configured ? 200 : 503, { ok: controls.configured, controls });
      });
      return true;
    }
    if (req.method === 'PATCH' && url.pathname === '/api/admin/server-controls') {
      await adminJson(req, res, async user => {
        const body = await readBody(req);
        const maintenance_enabled = body.maintenance_enabled === true;
        const maintenance_message = cleanText(body.maintenance_message, 500, DEFAULT_MESSAGE);
        const feature_flags = safeFlags(body.feature_flags);
        const rows = await supabaseRestRequest('upo_server_controls', {
          environment: 'eq.' + environment
        }, {
          method: 'PATCH', prefer: 'return=representation',
          body: { maintenance_enabled, maintenance_message, feature_flags,
            updated_by: user.id, updated_at: new Date().toISOString() }
        });
        const item = Array.isArray(rows) ? rows[0] : rows;
        if (!item) return json(res, 503, { error: 'Chưa cài migration upo_admin_operations_v1.sql.' });
        controlsCache = null;
        await adminAudit(user.id, 'server_controls.update', 'server_controls', environment,
          { maintenance_enabled, feature_flags });
        return json(res, 200, { ok: true, controls: await loadControls(true) });
      });
      return true;
    }
    return handlePlayerMissions(req, res, url);
  }

  async function guard(req, res, url) {
    if (url.pathname === '/api/server/status' && req.method === 'GET') {
      const controls = await loadControls();
      json(res, 200, {
        ok: true, maintenance_enabled: controls.maintenance_enabled,
        maintenance_message: controls.maintenance_enabled ? controls.maintenance_message : '',
        feature_flags: controls.feature_flags
      });
      return true;
    }
    const route = url.pathname;
    if (!route.startsWith('/api/') || route.startsWith('/api/admin/') || route.startsWith('/api/auth/') || route === '/api/health') return false;
    let feature = '';
    if (route.startsWith('/api/online/')) feature = 'online';
    else if (route === '/api/rooms' || route.startsWith('/api/rooms/')) feature = 'pvp';
    else if (route.startsWith('/api/coop/rooms')) feature = 'coop';
    else if (route.startsWith('/api/trades')) feature = 'trading';
    else if (route.startsWith('/api/tournaments')) feature = 'tournaments';
    const controls = await loadControls();
    if (feature && controls.feature_flags[feature] === false) {
      json(res, 503, { error: 'Tính năng ' + feature.toUpperCase() + ' đang tạm tắt để bảo trì.', code: 'feature_disabled' });
      return true;
    }
    const isProtectedAdminOrAuth = route.startsWith('/api/admin/') || route.startsWith('/api/auth/');
    if (controls.maintenance_enabled && route.startsWith('/api/') &&
        req.method !== 'GET' && !isProtectedAdminOrAuth) {
      json(res, 503, { error: controls.maintenance_message || DEFAULT_MESSAGE, code: 'maintenance_mode' });
      return true;
    }
    return false;
  }

  function renderAdminOperationsPage(baseHtml) {
    let html = String(baseHtml || '');
    const nav = '<button type="button" data-jump="playstyleManagerPanel">🎮 Playstyle</button>' +
      '<button type="button" data-jump="missionPanel">🎯 Nhiệm vụ</button>' +
      '<button type="button" data-jump="serverControlPanel">🛠️ Điều khiển Server</button>' +
      '<button type="button" data-jump="seasonPanel">🏆 Seasons</button>';
    if (html.includes('</nav>')) html = html.replace('</nav>', nav + '</nav>');
    if (html.includes('</main>')) html = html.replace('</main>', panelHtml + '</main>');
    html = html.replace('async function loadEvents(){const data=await api("/api/admin/events")',
      'async function loadEvents(){if(window.upoAdminOpsLoadSeasons)await window.upoAdminOpsLoadSeasons();const data=await api("/api/admin/events")');
    return html;
  }

  return { handle, guard, recordActivity, loadControls, renderAdminOperationsPage, validateSeasonId };
}

module.exports = { makeOperations };
