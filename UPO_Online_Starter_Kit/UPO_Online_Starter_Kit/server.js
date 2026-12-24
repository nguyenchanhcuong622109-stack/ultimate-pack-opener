'use strict';

// ULTIMATE PACK OPENER 13.1.3 - Compact UI / Mobile Revolution; online preview configuration.
// Uses only Node.js built-ins. Room state is held in memory; restarting the server clears active rooms.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createPackEngine } = require('./upo_online_pack_engine');
const { makeOperations } = require('./upo_admin_operations');
const { normalizeCustomCardPlaystyle } = require('./upo_custom_card_playstyle');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const HTML_PATH = path.join(__dirname, 'ultimate_pack_opener.html');
const ROOM_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_ROOMS = 1000;
const rateBuckets = new Map();
const RARITIES = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Divine', 'Boss', 'Secret', 'Celestival', 'Transcendent', 'Limited'];
const REACTIONS = new Set(['🔥', '💀', '👏', '😎', 'GG']);
const rooms = new Map();
const coopRooms = new Map();
const tournaments = new Map();
const tradeRooms = new Map();
const TOURNAMENTS_FILE = path.join(__dirname, 'tournaments.v10.json');
const CARD_DB_PATH = path.join(__dirname, 'upo11_card_database.json');
function loadAdminCardCatalog() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CARD_DB_PATH, 'utf8'));
    if (!parsed || !Array.isArray(parsed.cards)) throw new Error('Card database has no cards array.');
    return new Map(parsed.cards.filter(card => card && /^[A-Z]{3}-[0-9]{3}$/.test(card.card_id || '')).map(card => [card.card_id, {
      card_id: card.card_id,
      pack_key: card.pack_key,
      pack_name: card.pack_name,
      name: card.name,
      emoji: card.emoji,
      rarity: card.rarity,
      description: card.description || '',
      visual_motif: card.visual_motif || '',
      animation_id: card.animation_id || '',
      animation_scene: card.animation_scene || '',
      animation_duration_ms: Number(card.animation_duration_ms) || 5000
    }]));
  } catch (error) {
    console.error('[UPO Admin] Could not load card catalogue:', error.message);
    return new Map();
  }
}
const ADMIN_CARD_CATALOG = loadAdminCardCatalog();

let ONLINE_PACK_ENGINE = null;
try {
  ONLINE_PACK_ENGINE = createPackEngine({ databasePath: CARD_DB_PATH });
  console.log('[UPO Online Packs] Loaded trusted card catalogue:', ONLINE_PACK_ENGINE.totalCards);
} catch (error) {
  console.error('[UPO Online Packs] Pack engine unavailable:', error.message);
}


const COOP_BOSSES = {
  pokemon: { id:'pokemon', category:'POKÉMON', name:'ANCIENT DRAGON COLOSSUS', emoji:'🐉', hp:1020, ability:'Long Giáp: mỗi đòn thứ ba giảm 20% sát thương.' },
  football: { id:'football', category:'BÓNG ĐÁ', name:'GOAT GUARDIAN', emoji:'⚽', hp:1100, ability:'High Press: mỗi đòn thứ hai phản công mạnh hơn.' },
  meme: { id:'meme', category:'MEME', name:'CHAOS OVERLORD', emoji:'🗿', hp:980, ability:'Meme RNG: có 20% cơ hội né một phần sát thương.' },
  basketball: { id:'basketball', category:'BÓNG RỔ', name:'RIM REAPER', emoji:'🏀', hp:1070, ability:'Full Court Press: phản công tăng dần theo lượt.' },
  anime_heroes: { id:'anime_heroes', category:'ANIME HEROES', name:'VOID EMPEROR', emoji:'🌌', hp:1280, ability:'Void Shield: mỗi đòn đánh thứ ba giảm 28% sát thương nhận vào.' },
  supercar: { id:'supercar', category:'SUPERCAR', name:'OMEGA RACER', emoji:'🏎️', hp:1360, ability:'Nitro Overdrive: lượt thứ tư phản công thêm 12 sát thương.' }
};

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}

function cleanText(value, max, fallback = '') {
  return String(value ?? '')
    .replace(/[<>\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max) || fallback;
}

function rateLimited(req, bucket, limit, windowMs, identity = '') {
  const ip = req.socket.remoteAddress || 'unknown';
  // Authenticated Online routes use the account ID so users behind one hosting proxy
  // do not consume each other's rate-limit budget. Other routes keep the IP-based key.
  const key = `${identity ? 'user:' + identity : ip}:${bucket}`;
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || now - entry.start >= windowMs) { entry = { start: now, count: 0 }; rateBuckets.set(key, entry); }
  entry.count += 1;
  // Bound the bookkeeping map so stale client addresses do not accumulate forever.
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (now - v.start > 10 * 60 * 1000) rateBuckets.delete(k);
  }
  return entry.count > limit;
}

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(code) || coopRooms.has(code) || tournaments.has(code) || tradeRooms.has(code));
  return code;
}

function parseDeck(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 5) {
    throw Object.assign(new Error('Chọn từ 1 đến 5 thẻ để vào PvP.'), { status: 400 });
  }
  return input.map((card) => {
    if (!card || typeof card !== 'object') throw Object.assign(new Error('Dữ liệu thẻ không hợp lệ.'), { status: 400 });
    const rarity = RARITIES.includes(card.rarity) ? card.rarity : 'Common';
    const rawPower = Number(card.power);
    const power = Number.isFinite(rawPower) ? Math.max(10, Math.min(600, Math.round(rawPower))) : 50;
    return {
      name: cleanText(card.name, 40, 'Unknown card'),
      emoji: cleanText(card.emoji, 12, '🎴'),
      rarity,
      pack: cleanText(card.pack, 24, 'COLLECTIBLE'),
      power,
      starLevel: Number.isFinite(Number(card.starLevel)) ? Math.max(1, Math.min(10, Math.round(Number(card.starLevel)))) : 1
    };
  });
}

function getPlayer(room, token) {
  if (typeof token !== 'string' || token.length < 32) return -1;
  return room.players.findIndex((player) => player && player.token === token);
}

function viewFor(room, playerIndex) {
  const now = Date.now();
  return {
    ok: true,
    code: room.code,
    visibility: room.visibility || 'private',
    roomName: room.roomName || 'Phòng PvP',
    status: room.status,
    myIndex: playerIndex,
    turn: room.turn,
    turnNumber: room.turnNumber,
    hp: room.hp,
    shields: room.shields,
    used: room.used,
    winnerIndex: room.winnerIndex,
    resultReason: room.resultReason,
    players: room.players.map((player, index) => player ? {
      index,
      name: player.name,
      online: now - player.lastSeen < 18000,
      deckCount: player.deck.length,
      usedCount: room.used[index].length
    } : null),
    me: {
      name: room.players[playerIndex].name,
      deck: room.players[playerIndex].deck,
      used: room.used[playerIndex]
    },
    logs: room.logs.slice(-24)
  };
}

function parseCoopDeck(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) throw Object.assign(new Error('Mỗi người chọn từ 1 đến 3 thẻ đi farm.'), { status: 400 });
  return input.map((card) => {
    if (!card || typeof card !== 'object') throw Object.assign(new Error('Dữ liệu thẻ không hợp lệ.'), { status: 400 });
    const rarity = RARITIES.includes(card.rarity) ? card.rarity : 'Common';
    const rawPower = Number(card.power);
    return { name: cleanText(card.name, 40, 'Unknown card'), emoji: cleanText(card.emoji, 12, '🎴'), rarity, pack: cleanText(card.pack, 24, 'COLLECTIBLE'), power: Number.isFinite(rawPower) ? Math.max(10, Math.min(600, Math.round(rawPower))) : 50, starLevel: Number.isFinite(Number(card.starLevel)) ? Math.max(1, Math.min(10, Math.round(Number(card.starLevel)))) : 1 };
  });
}
function coopPlayerIndex(room, token) { if (typeof token !== 'string' || token.length < 32) return -1; return room.players.findIndex(p => p && p.token === token); }
function coopViewFor(room, playerIndex) {
  const now = Date.now(); const boss = COOP_BOSSES[room.bossId];
  return { ok:true, code:room.code, visibility:room.visibility || 'private', roomName:room.roomName || 'Party Co-op', status:room.status, victory:room.victory, boss:{ id:boss.id,category:boss.category,name:boss.name,emoji:boss.emoji,ability:boss.ability }, hp:room.bossHp,maxHp:room.maxHp, players:room.players.map((p,index)=>({ index,name:p.name,online:now-p.lastSeen<18000,hp:p.hp,damage:p.damage,usedCount:p.used.length,deckCount:p.deck.length,left:p.left })), me:{ name:room.players[playerIndex].name,deck:room.players[playerIndex].deck,used:room.players[playerIndex].used,hp:room.players[playerIndex].hp }, logs:room.logs.slice(-40) };
}

function pruneRooms() {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [code, room] of rooms) { if (room.updatedAt < cutoff) rooms.delete(code); }
  for (const [code, room] of coopRooms) { if (room.updatedAt < cutoff) coopRooms.delete(code); }
  for (const [code, room] of tradeRooms) { if (room.updatedAt < cutoff) tradeRooms.delete(code); }
}

async function readBody(req, maxBytes = 32 * 1024) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw Object.assign(new Error('Dữ liệu gửi lên quá lớn.'), { status: 413 });
    }
  }
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw Object.assign(new Error('JSON không hợp lệ.'), { status: 400 }); }
}

function tradePlayerIndex(room, token) { if (typeof token !== 'string' || token.length < 32) return -1; return room.players.findIndex(p => p && p.token === token); }
function sanitizeTradeOffer(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 5) throw Object.assign(new Error('Mỗi bên phải gửi từ 1 đến 5 thẻ.'), { status:400 });
  const seen = new Set();
  return input.map(card => {
    if (!card || typeof card !== 'object') throw Object.assign(new Error('Dữ liệu thẻ giao dịch không hợp lệ.'), { status:400 });
    const id = cleanText(card.id, 100);
    if (!id || seen.has(id)) throw Object.assign(new Error('ID thẻ bị thiếu hoặc trùng.'), { status:400 });
    seen.add(id);
    const cardId = cleanText(card.cardId,100);
    const rarity = RARITIES.includes(card.rarity) ? card.rarity : 'Common';
    if (rarity === 'Boss') throw Object.assign(new Error('Thẻ Boss không thể giao dịch.'), { status:400 });
    const power = Number(card.power);
    const basePower = Number(card.basePower);
    const starLevel = Number(card.starLevel);
    const customCard = /^CUS-[0-9]{3}$/.test(cardId);
    const customCardVersion = Number(card.customCardVersion);
    const animationDurationMs = Number(card.animationDurationMs);
    return {
      id, cardId, isCustomCard:customCard,
      customCardVersion:customCard && Number.isSafeInteger(customCardVersion) ? Math.max(1,Math.min(1000000,customCardVersion)) : 1,
      name:cleanText(card.name,60,'Unknown card'), emoji:cleanText(card.emoji,8,'🎴'),
      rarity, pack:cleanText(card.pack,30,'Unknown pack'), packKey:cleanText(card.packKey,30), variant:['Normal','Foil','Holographic','Animated','Aurora','Glitch'].includes(card.variant)?card.variant:'Normal',
      power:Number.isFinite(power)?Math.max(10,Math.min(600,Math.round(power))):50,
      basePower:Number.isFinite(basePower)?Math.max(10,Math.min(600,Math.round(basePower))):50,
      starLevel:Number.isFinite(starLevel)?Math.max(1,Math.min(10,Math.round(starLevel))):1,
      evolutionLevel:Number.isFinite(Number(card.evolutionLevel))?Math.max(1,Math.min(10,Math.round(Number(card.evolutionLevel)))):1,
      skillStage:cleanText(card.skillStage,20),
      description:cleanText(card.description,240), visualMotif:cleanText(card.visualMotif,160),
      animationDurationMs:Number.isFinite(animationDurationMs)?Math.max(500,Math.min(10000,Math.round(animationDurationMs))):5000,
      animationId:cleanText(card.animationId,100), animationScene:cleanText(card.animationScene,500)
    };
  });
}
function tradeView(room, token) {
  const meIndex = tradePlayerIndex(room, token);
  const otherIndex = meIndex === 0 ? 1 : 0;
  const me = room.players[meIndex]; const other = room.players[otherIndex];
  const publicPlayer = p => p ? ({ name:p.name, confirmed:!!p.confirmed, offer:p.offer.map(c=>({...c})) }) : null;
  return { ok:true, code:room.code, status:room.status, meIndex, players:room.players.map(publicPlayer), myOffer:me?.offer.map(c=>({...c})) || [], theirOffer:other?.offer.map(c=>({...c})) || [], createdAt:room.createdAt, updatedAt:room.updatedAt };
}

function finishIfNeeded(room) {
  const exhausted0 = room.used[0].length >= room.players[0].deck.length;
  const exhausted1 = room.used[1].length >= room.players[1].deck.length;
  if (room.hp[0] <= 0 || room.hp[1] <= 0) {
    room.status = 'finished';
    room.winnerIndex = room.hp[0] <= 0 ? 1 : 0;
    room.resultReason = 'HP về 0';
    return;
  }
  if (exhausted0 && exhausted1) {
    room.status = 'finished';
    room.winnerIndex = room.hp[0] === room.hp[1] ? null : (room.hp[0] > room.hp[1] ? 0 : 1);
    room.resultReason = room.winnerIndex === null ? 'Hòa điểm HP' : 'Đã dùng hết thẻ';
  }
}


function saveTournaments() {
  try {
    const temp = `${TOURNAMENTS_FILE}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...tournaments.values()]), { mode: 0o600 });
    fs.renameSync(temp, TOURNAMENTS_FILE);
  } catch (error) {
    console.error('Không thể lưu tournament:', error.message);
  }
}
function loadTournaments() {
  try {
    const parsed = JSON.parse(fs.readFileSync(TOURNAMENTS_FILE, 'utf8'));
    if (Array.isArray(parsed)) for (const t of parsed) if (t && /^[A-Z0-9]{6}$/.test(t.code || '') && Array.isArray(t.entrants)) tournaments.set(t.code, t);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Không thể đọc tournaments.v10.json:', error.message);
  }
}
function makeInviteCode(tournament) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''); }
  while (code === tournament.code || tournament.teams.some(team => team.inviteCode === code));
  return code;
}
function tournamentPlayerIndex(tournament, token) {
  if (typeof token !== 'string' || token.length < 32) return -1;
  return tournament.entrants.findIndex(player => player.token === token);
}
function tournamentCompetitor(t, id) {
  if (!id) return null;
  if (t.format === 'solo') {
    const player = t.entrants.find(x => x.id === id);
    return player ? { id, name: player.name, members: [player.name] } : null;
  }
  const team = t.teams.find(x => x.id === id);
  if (!team) return null;
  const members = team.memberIds.map(mid => t.entrants.find(x => x.id === mid)).filter(Boolean);
  return { id, name: team.name, members: members.map(x => x.name) };
}
function tournamentRoundStatus(round) {
  if (round.matches.every(m => ['complete', 'bye'].includes(m.status))) return 'complete';
  if (round.matches.some(m => m.status === 'disputed')) return 'disputed';
  return 'running';
}
function propagateTournament(t) {
  for (let r = 1; r < t.rounds.length; r++) {
    const previous = t.rounds[r - 1].matches;
    for (let i = 0; i < t.rounds[r].matches.length; i++) {
      const match = t.rounds[r].matches[i];
      const left = previous[i * 2];
      const right = previous[i * 2 + 1];
      const leftDone = left && ['complete', 'bye'].includes(left.status);
      const rightDone = right && ['complete', 'bye'].includes(right.status);
      if (!leftDone || !rightDone) continue;
      match.sides = [left.winnerId || null, right.winnerId || null];
      if (match.sides[0] && match.sides[1]) {
        if (match.status === 'waiting') match.status = 'pending';
      } else if (match.sides[0] || match.sides[1]) {
        match.winnerId = match.sides[0] || match.sides[1];
        match.status = 'bye';
      } else {
        match.winnerId = null;
        match.status = 'complete';
      }
    }
  }
  if (t.rounds.length) {
    const finalMatch = t.rounds[t.rounds.length - 1].matches[0];
    if (finalMatch && ['complete', 'bye'].includes(finalMatch.status) && finalMatch.winnerId) {
      t.championId = finalMatch.winnerId;
      t.status = 'finished';
      t.finishedAt = Date.now();
    }
  }
  t.rounds.forEach(round => { round.status = tournamentRoundStatus(round); });
}
function buildTournamentBracket(t) {
  const competitors = t.format === 'solo'
    ? t.entrants.map(p => p.id)
    : t.teams.filter(team => team.memberIds.length === 2).map(team => team.id);
  // Fisher-Yates shuffle so registration order does not decide every matchup.
  for (let i = competitors.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1); [competitors[i], competitors[j]] = [competitors[j], competitors[i]];
  }
  let size = 1; while (size < competitors.length) size *= 2;
  const slots = competitors.slice(); while (slots.length < size) slots.push(null);
  const rounds = [];
  let count = size / 2;
  for (let r = 0; r < Math.log2(size); r++) {
    const matches = [];
    for (let i = 0; i < count; i++) {
      const sides = r === 0 ? [slots[i * 2], slots[i * 2 + 1]] : [null, null];
      const hasBye = r === 0 && (!!sides[0] !== !!sides[1]);
      const emptyBye = r === 0 && !sides[0] && !sides[1];
      matches.push({ id: `R${r + 1}M${i + 1}`, round: r + 1, index: i, sides, status: hasBye || emptyBye ? 'bye' : (r === 0 ? 'pending' : 'waiting'), winnerId: hasBye ? (sides[0] || sides[1]) : null, reports: [null, null], createdAt: Date.now(), confirmedAt: hasBye ? Date.now() : null });
    }
    rounds.push({ number: r + 1, title: r === Math.log2(size) - 1 ? 'CHUNG KẾT' : (r === Math.log2(size) - 2 ? 'BÁN KẾT' : (r === 0 ? 'VÒNG ĐẦU' : `VÒNG ${r + 1}`)), status: 'waiting', matches });
    count = Math.max(1, count / 2);
  }
  t.rounds = rounds;
  t.status = 'running';
  t.startedAt = Date.now();
  propagateTournament(t);
}
function tournamentView(t, token = '') {
  const playerIndex = tournamentPlayerIndex(t, token);
  const me = playerIndex >= 0 ? t.entrants[playerIndex] : null;
  const teams = t.teams.map(team => ({ id: team.id, name: team.name, memberCount: team.memberIds.length, members: team.memberIds.map(id => t.entrants.find(p => p.id === id)?.name || 'Player'), full: team.memberIds.length === 2 }));
  const entrants = t.entrants.map(p => ({ id: p.id, name: p.name, teamId: p.teamId, teamName: t.teams.find(team => team.id === p.teamId)?.name || '' }));
  const rounds = t.rounds.map(round => ({ number: round.number, title: round.title, status: round.status, matches: round.matches.map(match => ({ id: match.id, round: match.round, status: match.status, sides: match.sides.map(id => tournamentCompetitor(t, id)), winner: tournamentCompetitor(t, match.winnerId), reports: match.reports.map(x => x === null ? null : x), reportsCount: match.reports.filter(x => x !== null).length })) }));
  let myTeamInviteCode = null;
  if (me?.teamId) myTeamInviteCode = t.teams.find(team => team.id === me.teamId)?.inviteCode || null;
  return {
    ok: true, code: t.code, name: t.name, format: t.format, visibility: t.visibility,
    status: t.status, capacity: t.capacity, playerCount: t.entrants.length,
    competitorCount: t.format === 'solo' ? t.entrants.length : teams.length,
    maxCompetitors: t.format === 'solo' ? t.capacity : t.capacity / 2,
    hostName: t.hostName, isHost: !!me && me.id === t.hostEntrantId,
    myEntrantId: me?.id || null, myCompetitorId: me ? (t.format === 'solo' ? me.id : me.teamId) : null, myTeamInviteCode,
    myTeamIsCaptain: !!me && !!me.teamId && t.teams.find(team => team.id === me.teamId)?.memberIds[0] === me.id,
    createdAt: t.createdAt, startedAt: t.startedAt || null, champion: tournamentCompetitor(t, t.championId),
    entrants, teams, rounds
  };
}
function tournamentMatchForReport(t, matchId) {
  for (const round of t.rounds) {
    const match = round.matches.find(m => m.id === matchId);
    if (match) return match;
  }
  return null;
}
function persistTournament(t) { t.updatedAt = Date.now(); saveTournaments(); }
loadTournaments();

// Supabase configuration is server-only. Never expose SUPABASE_SECRET_KEY to the browser.
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_PUBLISHABLE_KEY = String(process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
const SUPABASE_SECRET_KEY = String(process.env.SUPABASE_SECRET_KEY || '').trim();
const PUBLIC_APP_URL = String(process.env.PUBLIC_APP_URL || '').trim();
const UPO_ENVIRONMENT = String(process.env.UPO_ENVIRONMENT || (process.env.RENDER_SERVICE_ID === 'srv-dcj0ifuc6qcc739u8a20' ? 'preview' : 'production')).trim().toLowerCase() === 'preview' ? 'preview' : 'production';
const ECONOMY_PACK_KEYS = ['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow'];
const ECONOMY_RARITIES = ['Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited'];

function isSupabaseConfigured() {
  try {
    const parsed = new URL(SUPABASE_URL);
    return parsed.protocol === 'https:' &&
      SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_') &&
      SUPABASE_SECRET_KEY.startsWith('sb_secret_');
  } catch {
    return false;
  }
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1] : '';
}

async function supabaseAuthUser(accessToken) {
  if (!isSupabaseConfigured()) {
    throw Object.assign(new Error('Supabase chưa được cấu hình đầy đủ trên máy chủ.'), { status: 503 });
  }
  let response;
  try {
    response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${accessToken}`
      },
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw Object.assign(new Error('Không thể kết nối Supabase Auth. Thử lại sau nhé.'), { status: 502 });
  }
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error('Phiên đăng nhập không hợp lệ hoặc đã hết hạn.'), { status: 401 });
  }
  if (!response.ok) {
    console.error('[UPO Supabase Auth] HTTP', response.status);
    throw Object.assign(new Error('Supabase Auth tạm thời không phản hồi đúng.'), { status: 502 });
  }
  const user = await response.json();
  if (!user || typeof user.id !== 'string') {
    throw Object.assign(new Error('Supabase trả về tài khoản không hợp lệ.'), { status: 502 });
  }
  return user;
}

async function authenticatedSupabaseUser(req) {
  const token = bearerToken(req);
  if (!token) throw Object.assign(new Error('Cần đăng nhập để tiếp tục.'), { status: 401 });
  return supabaseAuthUser(token);
}

async function supabaseAdminRole(userId) {
  if (!isSupabaseConfigured()) {
    throw Object.assign(new Error('Supabase chưa được cấu hình đầy đủ trên máy chủ.'), { status: 503 });
  }
  const endpoint = new URL('/rest/v1/admin_roles', SUPABASE_URL);
  endpoint.searchParams.set('select', 'role');
  endpoint.searchParams.set('user_id', `eq.${userId}`);
  endpoint.searchParams.set('limit', '1');
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw Object.assign(new Error('Không thể kiểm tra quyền Admin trên Supabase.'), { status: 502 });
  }
  if (!response.ok) {
    console.error('[UPO Admin Role] HTTP', response.status);
    throw Object.assign(new Error('Không thể đọc quyền Admin. Kiểm tra bảng admin_roles và quyền API.'), { status: 502 });
  }
  const rows = await response.json();
  return Array.isArray(rows) && rows.length && ['owner', 'admin'].includes(rows[0].role)
    ? rows[0].role
    : null;
}

async function supabaseRestRequest(resource, query = {}, options = {}) {
  if (!isSupabaseConfigured()) throw Object.assign(new Error('Supabase chưa được cấu hình đầy đủ.'), { status: 503 });
  const endpoint = new URL('/rest/v1/' + resource, SUPABASE_URL);
  for (const [key, value] of Object.entries(query)) endpoint.searchParams.set(key, String(value));
  const headers = { apikey: SUPABASE_SECRET_KEY, Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.prefer) headers.Prefer = options.prefer;
  let response;
  try {
    response = await fetch(endpoint, { method: options.method || 'GET', headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(12000) });
  } catch {
    throw Object.assign(new Error('Không thể kết nối Supabase Data API.'), { status: 502 });
  }
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch {}
  if (!response.ok) {
    const message = data && (data.message || data.hint || data.details);
    const status = response.status === 409 ? 409 : (response.status >= 400 && response.status < 500 ? 400 : 502);
    throw Object.assign(new Error(message || 'Supabase Data API từ chối yêu cầu (' + response.status + ').'), { status, code: 'SUPABASE_DATA_API' });
  }
  return data;
}


// Player RPCs execute with the player's own JWT so auth.uid() is the real player,
// while the server-only service-role key remains confined to Admin/read-only server work.
async function supabasePlayerRpc(req, functionName, args) {
  const token = bearerToken(req);
  if (!token) throw Object.assign(new Error('Bạn cần đăng nhập tài khoản UPO.'), { status: 401 });
  if (!['claim_server_gift_v3', 'claim_redeem_code_v3'].includes(functionName)) {
    throw Object.assign(new Error('Thao tác người chơi không hợp lệ.'), { status: 400 });
  }
  if (!isSupabaseConfigured()) throw Object.assign(new Error('Supabase chưa được cấu hình đầy đủ.'), { status: 503 });
  let response;
  try {
    response = await fetch(new URL('/rest/v1/rpc/' + functionName, SUPABASE_URL), {
      method: 'POST',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(12000)
    });
  } catch {
    throw Object.assign(new Error('Không thể kết nối Supabase để nhận thưởng.'), { status: 502 });
  }
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch {}
  if (!response.ok) {
    const message = String(data && (data.message || data.hint || data.details) || '');
    if (response.status === 404 || /claim_(server_gift|redeem_code)_v3|schema cache/i.test(message)) {
      throw Object.assign(new Error('Chưa cài Player Sync V1 trong Supabase. Hãy chạy file upo_player_sync_v1.sql.'), { status: 503 });
    }
    const status = response.status === 401 || response.status === 403 ? 401 :
      (response.status >= 500 ? 502 : 400);
    throw Object.assign(new Error(message || 'Supabase không thể xử lý phần thưởng lúc này.'), { status });
  }
  return data;
}

async function requireAdmin(req) {
  const user = await authenticatedSupabaseUser(req);
  const role = await supabaseAdminRole(user.id);
  if (!role) throw Object.assign(new Error('Tài khoản chưa được cấp quyền Admin.'), { status: 403 });
  return { user, role };
}

async function adminAudit(adminId, action, targetType, targetId, details = {}) {
  try {
    await supabaseRestRequest('admin_audit_logs', {}, {
      method: 'POST', prefer: 'return=minimal',
      body: { admin_id: adminId, action, target_type: targetType, target_id: targetId ? String(targetId) : null, details }
    });
  } catch (error) {
    console.error('[UPO Admin Audit] Could not write audit log:', error.message);
  }
}

function adminRewards(input, selectedCardId = '', allowEmpty = false) {
  const source = input && typeof input === 'object' ? input : {};
  const coins = Number(source.coins ?? 0);
  const diamonds = Number(source.diamonds ?? 0);
  const tickets = Number(source.premium_tickets ?? 0);
  if (!Number.isSafeInteger(coins) || coins < 0 || coins > 999999999999999 ||
      !Number.isSafeInteger(diamonds) || diamonds < 0 || diamonds > 999999999999999 ||
      !Number.isSafeInteger(tickets) || tickets < 0 || tickets > 999999999) {
    throw Object.assign(new Error('Phần thưởng phải là số nguyên không âm hợp lệ.'), { status: 400 });
  }
  const rewards = { coins, diamonds, premium_tickets: tickets };
  if (selectedCardId) {
    const cardId = cleanText(selectedCardId, 16).toUpperCase();
    const card = ADMIN_CARD_CATALOG.get(cardId);
    if (!card) throw Object.assign(new Error('Không tìm thấy thẻ trong danh mục UPO 462 thẻ.'), { status: 400 });
    const ranges = {
      Common:[50,79], Uncommon:[80,119], Rare:[120,159], Epic:[160,199],
      Legendary:[200,239], Mythic:[240,279], Divine:[280,319],
      Secret:[330,349], Celestival:[350,374], Transcendent:[375,399], Limited:[600,600]
    };
    const range = ranges[card.rarity] || [50,79];
    const basePower = crypto.randomInt(range[0], range[1] + 1);
    rewards.card = { ...card, base_power: basePower };
  }
  if (!allowEmpty && coins + diamonds + tickets === 0 && !rewards.card) {
    throw Object.assign(new Error('Hãy nhập Xu, Kim cương, Vé Premium hoặc chọn một thẻ để tặng.'), { status: 400 });
  }
  return rewards;
}

async function adminGiftCodeRewards(input, selectedCardId = '') {
  if (!selectedCardId) return adminRewards(input, '', false);
  const cardId = cleanText(selectedCardId, 16).toUpperCase();
  if (ADMIN_CARD_CATALOG.has(cardId)) return adminRewards(input, cardId, false);
  if (!/^CUS-[0-9]{3}$/.test(cardId)) {
    throw Object.assign(new Error('Không tìm thấy thẻ UPO hoặc thẻ Card Creator đang hoạt động.'), { status: 400 });
  }

  const rewards = adminRewards(input, '', true);
  const rows = await supabaseRestRequest('upo_custom_cards', {
    select: 'card_id,name,emoji,rarity,power,pack_key,description,revision,playstyle_mode,playstyle_key',
    card_id: 'eq.' + cardId,
    environment: 'eq.' + UPO_ENVIRONMENT,
    is_published: 'eq.true',
    limit: '1'
  });
  const card = (rows || [])[0];
  const packName = card && CUSTOM_CARD_PACK_NAMES[card.pack_key];
  const power = Number(card && card.power);
  if (!card || !packName || !CUSTOM_CARD_RARITIES.includes(card.rarity) ||
      !Number.isInteger(power) || power < 10 || power > 600 ||
      !String(card.name || '').trim() || !String(card.emoji || '').trim()) {
    throw Object.assign(new Error('Không tìm thấy thẻ Card Creator đang hoạt động hoặc dữ liệu thẻ không hợp lệ.'), { status: 400 });
  }

  rewards.card = {
    card_id: card.card_id,
    pack_key: card.pack_key,
    pack_name: packName,
    name: card.name,
    emoji: card.emoji,
    rarity: card.rarity,
    description: card.description || '',
    base_power: power,
    playstyle_mode: card.playstyle_mode || 'none',
    playstyle_key: card.playstyle_key || null,
    playstyle_eligible: power >= 400 && (card.playstyle_mode || 'none') !== 'none',
    is_custom_card: true,
    custom_card_version: Math.max(1, Number(card.revision) || 1)
  };
  return rewards;
}

async function enrichCustomRewardReceipts(receipts) {
  const items = Array.isArray(receipts) ? receipts : [];
  const customIds = [...new Set(items.map(receipt => {
    const card = receipt && receipt.card_data;
    return card && String(card.cardId || card.card_id || '').toUpperCase();
  }).filter(cardId => /^CUS-[0-9]{3}$/.test(cardId)))];
  if (!customIds.length) return items;

  let rows = [];
  try {
    rows = await supabaseRestRequest('upo_custom_cards', {
      select: 'card_id,revision',
      environment: 'eq.' + UPO_ENVIRONMENT,
      card_id: 'in.(' + customIds.map(cardId => '"' + cardId + '"').join(',') + ')',
      limit: String(customIds.length)
    });
  } catch (error) {
    if (!/upo_custom_cards|schema cache|relation .* does not exist/i.test(String(error.message || ''))) throw error;
  }
  const versions = new Map((rows || []).map(row => [
    String(row.card_id || '').toUpperCase(),
    Math.max(1, Number(row.revision) || 1)
  ]));
  return items.map(receipt => {
    const card = receipt && receipt.card_data;
    const cardId = card && String(card.cardId || card.card_id || '').toUpperCase();
    if (!card || !/^CUS-[0-9]{3}$/.test(cardId)) return receipt;
    return {
      ...receipt,
      card_data: {
        ...card,
        isCustomCard: true,
        customCardVersion: versions.get(cardId) || Math.max(1, Number(card.customCardVersion) || 1)
      }
    };
  });
}

function adminDate(value, fallback, fieldName) {
  if (value === null || value === undefined || value === '') return fallback;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw Object.assign(new Error('Ngày ' + fieldName + ' không hợp lệ.'), { status: 400 });
  return date.toISOString();
}


async function loadEconomySettings(environment = UPO_ENVIRONMENT) {
  const rows = await supabaseRestRequest('upo_economy_settings', {
    select: 'environment,revision,pack_prices,premium_multiplier,premium_discount_5,premium_discount_10,standard_weights,premium_weights,updated_at',
    environment: 'eq.' + environment, limit: '1'
  });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw Object.assign(new Error('Chưa cài cấu hình nền kinh tế UPO. Hãy áp dụng migration upo_admin_events_economy_v1.sql.'), { status: 503 });
  return {
    environment: row.environment, revision: Number(row.revision) || 1, pack_prices: row.pack_prices,
    premium_multiplier: Number(row.premium_multiplier), premium_discount_5: Number(row.premium_discount_5),
    premium_discount_10: Number(row.premium_discount_10), standard_weights: row.standard_weights,
    premium_weights: row.premium_weights, updated_at: row.updated_at || null
  };
}

function validateEconomySettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  const packPrices = {};
  for (const key of ECONOMY_PACK_KEYS) {
    const value = Number(source.pack_prices && source.pack_prices[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000000000) {
      throw Object.assign(new Error('Giá từng pack phải là số nguyên từ 1 đến 1.000.000.000 Coins.'), { status: 400 });
    }
    packPrices[key] = value;
  }
  const multiplier = Number(source.premium_multiplier);
  const discount5 = Number(source.premium_discount_5);
  const discount10 = Number(source.premium_discount_10);
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 5 ||
      !Number.isFinite(discount5) || discount5 < 0 || discount5 > 0.5 ||
      !Number.isFinite(discount10) || discount10 < 0 || discount10 > 0.5) {
    throw Object.assign(new Error('Hệ số Premium phải từ 1–5; giảm giá x5/x10 từ 0–50%.'), { status: 400 });
  }
  const maxPremiumPrice = Math.max(...ECONOMY_PACK_KEYS.filter((key) => key !== 'rainbow')
    .map((key) => Math.floor(packPrices[key] * multiplier)));
  if (packPrices.rainbow <= maxPremiumPrice) {
    throw Object.assign(new Error('Giá Rainbow phải cao hơn Premium Pack đắt nhất (' + maxPremiumPrice.toLocaleString('vi-VN') + ' Coins). Mức tối thiểu hiện tại là ' + (maxPremiumPrice + 1).toLocaleString('vi-VN') + ' Coins.'), { status: 400 });
  }
  function validateWeights(value, label) {
    const weights = {};
    let total = 0;
    for (const rarity of ECONOMY_RARITIES) {
      const weight = Number(value && value[rarity]);
      if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
        throw Object.assign(new Error(label + ': mỗi tỷ lệ độ hiếm phải từ 0 đến 100%.'), { status: 400 });
      }
      weights[rarity] = weight; total += weight;
    }
    if (Math.abs(total - 100) > 0.01) {
      throw Object.assign(new Error(label + ': tổng 11 tỷ lệ phải bằng 100% (hiện tại ' + total.toFixed(3) + '%).'), { status: 400 });
    }
    if (['Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited'].reduce((sum,key)=>sum+weights[key],0) <= 0 ||
        ['Mythic','Divine','Secret','Celestival','Transcendent','Limited'].reduce((sum,key)=>sum+weights[key],0) <= 0) {
      throw Object.assign(new Error(label + ': phải còn xác suất cho các mốc bảo đảm Legendary và Mythic.'), { status: 400 });
    }
    return weights;
  }
  return {
    pack_prices: packPrices, premium_multiplier: multiplier,
    premium_discount_5: discount5, premium_discount_10: discount10,
    standard_weights: validateWeights(source.standard_weights, 'Standard'),
    premium_weights: validateWeights(source.premium_weights, 'Premium'),
  };
}

async function adminJson(req, res, handler) {
  try {
    const admin = await requireAdmin(req);
    return await handler(admin.user, admin.role);
  } catch (error) {
    return json(res, error.status || 500, { error: error.message || 'Lỗi xử lý Admin.' });
  }
}

async function supabasePasswordLogin(email, password) {
  if (!isSupabaseConfigured()) {
    throw Object.assign(new Error('Supabase chưa được cấu hình đầy đủ trên máy chủ.'), { status: 503 });
  }
  let response;
  try {
    response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(12000)
    });
  } catch {
    throw Object.assign(new Error('Không thể kết nối Supabase để đăng nhập.'), { status: 502 });
  }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 400 || response.status === 401) {
    throw Object.assign(new Error('Email hoặc mật khẩu không đúng, hoặc tài khoản chưa hoàn tất kích hoạt.'), { status: 401 });
  }
  if (!response.ok) {
    console.error('[UPO Supabase Login] HTTP', response.status);
    throw Object.assign(new Error('Supabase chưa thể xử lý đăng nhập lúc này.'), { status: 502 });
  }
  return payload;
}

const ADMIN_HTML = "<!doctype html>\n<html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#0b1220\"><title>UPO Admin Control Center</title>\n<style>\n:root{color-scheme:dark;font-family:Inter,system-ui,Segoe UI,sans-serif;background:#0b1220;color:#edf4ff}*{box-sizing:border-box}body{margin:0;padding:18px;background:radial-gradient(circle at 10% 0%,#203858,transparent 34%),#0b1220}main{max-width:1180px;margin:18px auto}header,.panel{background:#17263b;border:1px solid #38506f;border-radius:16px;padding:19px;margin:13px 0}header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.eyebrow{font-size:11px;letter-spacing:.16em;color:#91baff;font-weight:800}h1{font-size:clamp(25px,4vw,36px);margin:6px 0}h2{margin:0 0 12px}.muted,small{color:#aebed3}.hidden{display:none!important}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(285px,1fr));gap:12px}.nav{position:sticky;top:8px;z-index:10;display:flex;gap:7px;flex-wrap:wrap;padding:9px;background:#0d1b2df2;border:1px solid #415a7b;border-radius:13px;backdrop-filter:blur(12px)}.nav button{margin:0;padding:9px 12px;background:#263b58;color:#eaf2ff}.nav button:hover{background:#41658f}.pill{display:inline-block;background:#174434;color:#a9f1c8;border-radius:99px;padding:6px 10px;font-size:11px;font-weight:800}.toprow{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}label{display:block;font-size:13px;margin-top:8px;color:#d0dced}input,textarea,select{box-sizing:border-box;width:100%;padding:11px;margin:5px 0 8px;border:1px solid #526783;border-radius:9px;background:#0c1728;color:#fff;font:inherit}textarea{min-height:75px;resize:vertical}button{border:0;border-radius:9px;padding:10px 13px;margin:5px 4px 5px 0;background:#80adff;color:#071426;font-weight:800;cursor:pointer}button.secondary{background:#30445f;color:#f3f7ff}button:disabled{opacity:.5;cursor:not-allowed}.pair{display:grid;grid-template-columns:1fr 1fr;gap:8px}.giftSchedule{grid-template-columns:minmax(0,1fr)}.giftSchedule>div{min-width:0}.eventSchedule{display:flex!important;flex-direction:column!important;align-items:stretch!important;width:100%;gap:8px}.eventSchedule>div{display:block;width:100%;min-width:0}.eventSchedule input{display:block;width:100%;min-width:0;max-width:100%}.announcementSchedule{display:flex!important;flex-direction:column!important;align-items:stretch!important;width:100%;gap:8px}.announcementSchedule>div{display:block;width:100%;min-width:0}.announcementSchedule input{display:block;width:100%;min-width:0;max-width:100%}.check{display:flex;align-items:center;gap:8px}.check input{width:auto;margin:0}.check label{margin:0}.status{padding:11px;border-radius:9px;background:#10243a;white-space:pre-wrap;margin-top:10px}.good{color:#9af0bf}.bad{color:#ffb8be}.item{background:#0c1b2d;border:1px solid #2c425f;border-radius:10px;padding:12px;margin:8px 0;overflow-wrap:anywhere}.item strong{display:block;font-size:15px}.item pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#b6c6dc;font-size:12px;margin:7px 0}.cardPicker{border:1px solid #38506f;border-radius:12px;padding:12px;margin:12px 0;background:#0d1c30}.cardPicker h3{margin:0 0 5px}.cardPreview{padding:10px;border-radius:9px;background:#172c46;color:#dceaff;font-size:13px;min-height:42px}.cardSelect{min-height:150px}.cardSelect option{padding:5px}.sectionHeading{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.codeLabel{font-size:17px;color:#ffe08a;letter-spacing:.04em}.rewardLabel{color:#a8f0c5}.anchorPanel{scroll-margin-top:90px}footer{padding:12px 3px;color:#7890ad;font-size:12px}@media(max-width:600px){body{padding:10px}.pair{grid-template-columns:1fr}.panel{padding:14px}.nav button{flex:1 1 42%}}\n.uo-admin-two-panels{display:grid;gap:18px}.uo-admin-weight-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:8px}.uo-admin-econ-row{display:grid;grid-template-columns:1fr minmax(120px,170px);gap:10px;align-items:center;padding:9px;border:1px solid #344b6b;border-radius:9px;background:#0d1c30}@media(max-width:600px){.uo-admin-econ-row{grid-template-columns:1fr}}\\n\n.cc-layout{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);gap:14px;align-items:start}.cc-layout>div{min-width:0}.cc-preview{display:grid;justify-items:center;gap:6px;margin:12px 0;padding:15px;border:2px solid #8ca9da;border-radius:14px;background:linear-gradient(145deg,#314466,#111e34);text-align:center}.cc-preview-icon{font-size:52px}.cc-preview b{font-size:17px}.cc-preview span{color:#c0d2f1;font-size:12px}.cc-rules{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.cc-rule{display:grid;grid-template-columns:auto 1fr minmax(70px,100px) auto;gap:7px;align-items:center;padding:8px;border:1px solid #3b5478;border-radius:10px;background:#0e1b2d}.cc-rule input[type=checkbox]{width:17px;margin:0}.cc-rule input[type=number]{margin:0;padding:7px;min-width:0}.cc-rule span{font-size:12px}.cc-rule small{font-size:11px}.cc-check{display:flex;align-items:center;gap:8px;margin:10px 0}.cc-check input{width:17px;margin:0}.cc-grant{margin-top:15px;padding:13px;border:1px solid #415a7b;border-radius:12px;background:#102036}.cc-card-row{border:1px solid #3b5478;background:#101f34;border-radius:11px;padding:10px;margin:8px 0}.cc-card-row strong{display:block;overflow-wrap:anywhere}.cc-card-row pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,monospace;color:#b6c8e4;margin:6px 0}.cc-card-actions{display:flex;gap:6px;flex-wrap:wrap}.cc-card-actions button{font-size:11px;padding:8px 10px}@media(max-width:780px){.cc-layout{grid-template-columns:1fr}.cc-rules{grid-template-columns:1fr}}@media(max-width:420px){.cc-rule{grid-template-columns:auto 1fr minmax(55px,75px) auto}.cc-rule span{font-size:11px}}\n</style></head><body><main>\n<header><div><div class=\"eyebrow\">ULTIMATE PACK OPENER · SERVER ADMIN</div><h1>🛡️ Admin Control Center</h1><div class=\"muted\">Quản trị quà, thẻ tặng, Redeem Code và thông báo toàn server</div></div><span class=\"pill\">SECURE OWNER / ADMIN</span></header>\n<section id=\"login\" class=\"panel\"><h2>Đăng nhập chủ game</h2><p class=\"muted\">Dùng email và mật khẩu Supabase Auth đã được cấp quyền trong admin_roles.</p><form id=\"loginForm\"><label>Email</label><input id=\"email\" type=\"email\" required autocomplete=\"username\"><label>Mật khẩu</label><input id=\"password\" type=\"password\" required autocomplete=\"current-password\"><button id=\"loginButton\">Đăng nhập</button></form><div id=\"loginStatus\" class=\"status\">Mật khẩu không được lưu trong trình duyệt.</div></section>\n<section id=\"dashboard\" class=\"hidden\">\n<div class=\"panel\"><div class=\"toprow\"><div><span id=\"rolePill\" class=\"pill\">OWNER</span><h2 id=\"welcome\">Owner dashboard</h2><p id=\"account\" class=\"muted\"></p></div><div><button id=\"refreshButton\" class=\"secondary\">Làm mới dữ liệu</button><button id=\"logoutButton\" class=\"secondary\">Đăng xuất</button></div></div><div id=\"accessStatus\" class=\"status good\"></div><div id=\"catalogStatus\" class=\"muted\">Đang tải danh mục thẻ...</div></div>\n<nav class=\"nav\" aria-label=\"Điều hướng Admin\"><button type=\"button\" data-jump=\"customCardPanel\">🃏 Card Creator</button><button type=\"button\" data-jump=\"giftPanel\">🎁 Phát quà</button><button type=\"button\" data-jump=\"codePanel\">🎟️ Redeem Code</button><button type=\"button\" data-jump=\"eventsPanel\">📅 Sự kiện</button><button type=\"button\" data-jump=\"economyPanel\">💹 Nền kinh tế</button><button type=\"button\" data-jump=\"announcementPanel\">📢 Thông báo</button><button type=\"button\" data-jump=\"historyPanel\">📜 Lịch sử</button><button type=\"button\" data-jump=\"giftListPanel\">📦 Quà đã tạo</button><button type=\"button\" data-jump=\"codeListPanel\">🧾 Danh sách Code</button></nav>\n\n<div class=\"grid\">\n<section id=\"customCardPanel\" class=\"panel anchorPanel\">\n <div class=\"toprow\"><div><span class=\"pill\">CUSTOM CARD SYSTEM</span><h2>🃏 CARD CREATOR UPO</h2><p class=\"muted\">Tạo thẻ riêng, phát hành vào danh mục chung, cấu hình tỷ lệ trong từng pack và trao trực tiếp cho người chơi.</p></div><span class=\"pill\">POWER 10–600</span></div>\n <div class=\"cc-layout\"><div>\n  <form id=\"customCardForm\"><input id=\"ccEditingId\" type=\"hidden\">\n   <div class=\"pair\"><div><label for=\"ccName\">Tên thẻ</label><input id=\"ccName\" maxlength=\"60\" required placeholder=\"Ví dụ: UPO Thunder Dragon\"></div><div><label for=\"ccEmoji\">Icon / Emoji</label><input id=\"ccEmoji\" maxlength=\"12\" value=\"🎴\" required></div></div>\n   <div class=\"pair\"><div><label for=\"ccRarity\">Độ hiếm</label><select id=\"ccRarity\"><option>Common</option><option>Uncommon</option><option>Rare</option><option>Epic</option><option>Legendary</option><option>Mythic</option><option>Divine</option><option>Secret</option><option>Celestival</option><option>Transcendent</option><option>Limited</option></select></div><div><label for=\"ccPower\">POWER (10–600)</label><input id=\"ccPower\" type=\"number\" min=\"10\" max=\"600\" step=\"1\" value=\"100\" required></div></div>\n   <div class=\"pair\"><div><label for=\"ccPack\">Chủ đề mặc định</label><select id=\"ccPack\"><option value=\"pokemon\">Pokémon</option><option value=\"football\">Football</option><option value=\"meme\">Meme</option><option value=\"basketball\">Basketball</option><option value=\"anime_heroes\">Anime Heroes</option><option value=\"supercar\">Supercar</option><option value=\"rainbow\">Rainbow</option></select></div><div><label for=\"ccDescription\">Mô tả (tùy chọn)</label><input id=\"ccDescription\" maxlength=\"240\" placeholder=\"Mô tả ngắn về thẻ\"></div></div>\n   <div class=\"pair\"><div><label for=\"ccPlaystyleMode\">Playstyle Mode</label><select id=\"ccPlaystyleMode\"><option value=\"none\">None · Không gán</option><option value=\"tendency\">Tendency · Thiên hướng</option><option value=\"fixed\">Fixed · Cố định</option></select></div><div><label for=\"ccPlaystyleKey\">Playstyle của thẻ</label><select id=\"ccPlaystyleKey\"><option value=\"speed\">Speed · Tốc độ</option><option value=\"aggressive\">Aggressive · Tấn công</option><option value=\"defensive\">Defensive · Phòng thủ</option><option value=\"balanced\">Balanced · Cân bằng</option><option value=\"control\">Control · Kiểm soát</option><option value=\"synergy\">Synergy · Phối hợp</option></select></div></div>\n<p class=\"muted\" id=\"ccPlaystyleHint\">None: thẻ không có Playstyle riêng. Hiệu ứng Playstyle chỉ đủ điều kiện ở POWER từ 400.</p>\n   <div class=\"cc-preview\" id=\"ccPreview\"><div class=\"cc-preview-icon\">🎴</div><b>CHƯA ĐẶT TÊN</b><span>Common · POWER 100</span></div>\n   <label class=\"cc-check\"><input id=\"ccCatalogPublished\" type=\"checkbox\" checked> Phát hành vào danh mục thẻ chung toàn server</label>\n   <h3>🎁 Xuất hiện trong pack</h3><p class=\"muted\">Tỷ lệ là cơ hội chọn thẻ tùy chỉnh sau khi pack rút đúng độ hiếm. Tổng tỷ lệ custom cùng pack và độ hiếm không được vượt 100%.</p>\n   <div id=\"ccPackRules\" class=\"cc-rules\">\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"pokemon\"><span>⚡ Pokémon</span><input data-cc-weight=\"pokemon\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"football\"><span>⚽ Football</span><input data-cc-weight=\"football\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"meme\"><span>😂 Meme</span><input data-cc-weight=\"meme\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"basketball\"><span>🏀 Basketball</span><input data-cc-weight=\"basketball\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"anime_heroes\"><span>🌸 Anime Heroes</span><input data-cc-weight=\"anime_heroes\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n    <label class=\"cc-rule\"><input type=\"checkbox\" data-cc-pack=\"supercar\"><span>🏎️ Supercar</span><input data-cc-weight=\"supercar\" type=\"number\" min=\"0.0001\" max=\"100\" step=\"0.0001\" value=\"0.1\" disabled><small>%</small></label>\n       </div>\n   <label class=\"cc-check\" id=\"ccUpdateOwnedWrap\" hidden><input id=\"ccUpdateOwned\" type=\"checkbox\"> Cập nhật cả bản thẻ hiện tại người chơi đang sở hữu (bỏ chọn để chỉ áp dụng cho thẻ nhận sau này)</label>\n   <div class=\"pair\"><button id=\"ccSaveButton\" type=\"submit\">✨ TẠO THẺ</button><button id=\"ccCancelEdit\" type=\"button\" class=\"secondary\" hidden>Hủy chỉnh sửa</button></div>\n  </form>\n  <div id=\"ccEditorStatus\" class=\"status\">Thẻ chỉ được tạo sau khi máy chủ xác thực và lưu thành công.</div>\n </div><div>\n  <h3>📚 Kho thẻ tùy chỉnh</h3><div id=\"ccCardList\"><p class=\"muted\">Đăng nhập Admin để tải danh sách thẻ.</p></div>\n  <div class=\"cc-grant\"><h3>🎁 Trao thẻ trực tiếp</h3>\n   <label for=\"ccGrantCard\">Chọn thẻ</label><select id=\"ccGrantCard\"><option value=\"\">Chưa có thẻ</option></select>\n   <label for=\"ccPlayerQuery\">Tìm người chơi theo tên hoặc User ID</label><div class=\"pair\"><input id=\"ccPlayerQuery\" placeholder=\"Tên người chơi hoặc UUID\"><button id=\"ccFindPlayer\" type=\"button\" class=\"secondary\">Tìm</button></div>\n   <label for=\"ccPlayerSelect\">Người chơi nhận thẻ</label><select id=\"ccPlayerSelect\"><option value=\"\">Chưa chọn người chơi</option></select>\n   <label for=\"ccGrantQuantity\">Số lượng (1–10)</label><input id=\"ccGrantQuantity\" type=\"number\" min=\"1\" max=\"10\" step=\"1\" value=\"1\">\n   <button id=\"ccGrantButton\" type=\"button\">🎁 TRAO THẺ</button>\n   <div id=\"ccGrantStatus\" class=\"status\">Thẻ sẽ vào biên nhận thưởng để đồng bộ kho game và kho Online.</div>\n  </div>\n </div></div>\n</section>\n<section id=\"giftPanel\" class=\"panel anchorPanel\"><div class=\"sectionHeading\"><h2>🎁 Gift Distributor</h2><span class=\"pill\">TOÀN SERVER</span></div><p class=\"muted\">Tạo một món quà chung. Có thể kèm Coins, Diamonds, Premium Tickets và chọn chính xác một thẻ trong danh mục UPO.</p>\n<form id=\"giftForm\"><label>Tên gói quà</label><input id=\"giftTitle\" required maxlength=\"100\" placeholder=\"UPO GLOBAL GIFT\"><label>Lời nhắn</label><textarea id=\"giftMessage\" maxlength=\"500\" placeholder=\"Cảm ơn mọi người đã chơi UPO!\"></textarea><div class=\"pair\"><div><label>Coins</label><input id=\"giftCoins\" type=\"number\" min=\"0\" max=\"999999999999999\" step=\"1\" value=\"0\"></div><div><label>Diamonds</label><input id=\"giftDiamonds\" type=\"number\" min=\"0\" max=\"999999999999999\" step=\"1\" value=\"0\"></div></div><label>Premium Tickets</label><input id=\"giftTickets\" type=\"number\" min=\"0\" max=\"999999999\" step=\"1\" value=\"0\">\n<div class=\"cardPicker\"><h3>🎴 Chọn 1 thẻ tặng (không bắt buộc)</h3><p class=\"muted\">Tìm theo tên hoặc mã thẻ. Mỗi món quà chọn tối đa một thẻ.</p><input id=\"giftCardSearch\" placeholder=\"Tìm thẻ: Pikachu, Messi, FOO-065...\"><div class=\"pair\"><select id=\"giftCardPack\"><option value=\"\">Tất cả chủ đề</option><option value=\"pokemon\">Pokémon</option><option value=\"football\">Football</option><option value=\"meme\">Meme</option><option value=\"basketball\">Basketball</option><option value=\"anime_heroes\">Anime Heroes</option><option value=\"supercar\">Supercar</option></select><select id=\"giftCardRarity\"><option value=\"\">Tất cả độ hiếm</option><option>Common</option><option>Uncommon</option><option>Rare</option><option>Epic</option><option>Legendary</option><option>Mythic</option><option>Divine</option><option>Secret</option><option>Celestival</option><option>Transcendent</option><option>Limited</option></select></div><select id=\"giftCardSelect\" class=\"cardSelect\" size=\"6\"><option value=\"\">Không tặng thẻ</option></select><div id=\"giftCardPreview\" class=\"cardPreview\">Chưa chọn thẻ.</div><button class=\"secondary\" type=\"button\" data-clear-card=\"gift\">Bỏ chọn thẻ</button></div>\n<div class=\"pair giftSchedule\"><div><label>Bắt đầu</label><input id=\"giftStart\" type=\"datetime-local\"></div><div><label>Kết thúc</label><input id=\"giftEnd\" type=\"datetime-local\"></div></div><div class=\"check\"><input id=\"giftPublish\" type=\"checkbox\"><label for=\"giftPublish\">Phát hành ngay cho toàn server</label></div><button>Tạo quà server</button></form><div id=\"giftStatus\" class=\"status\">Người chơi đăng nhập tài khoản UPO trong game để nhận gói quà này. Mỗi tài khoản nhận một lần.</div></section>\n<section id=\"codePanel\" class=\"panel anchorPanel\"><div class=\"sectionHeading\"><h2>🎟️ Code Generator</h2><span class=\"pill\">REDEEM</span></div><p class=\"muted\">Tạo mã có giới hạn lượt và ngày hết hạn. Danh sách bên dưới sẽ ghi rõ từng mã và tất cả phần thưởng.</p>\n<form id=\"codeForm\"><label>Mã Redeem (để trống để tự tạo)</label><input id=\"codeValue\" maxlength=\"32\" placeholder=\"UPONEWYEAR2027\"><div class=\"pair\"><div><label>Coins</label><input id=\"codeCoins\" type=\"number\" min=\"0\" max=\"999999999999999\" step=\"1\" value=\"0\"></div><div><label>Diamonds</label><input id=\"codeDiamonds\" type=\"number\" min=\"0\" max=\"999999999999999\" step=\"1\" value=\"0\"></div></div><label>Premium Tickets</label><input id=\"codeTickets\" type=\"number\" min=\"0\" max=\"999999999\" step=\"1\" value=\"0\">\n<div class=\"cardPicker\"><h3>🎴 Chọn 1 thẻ trong Redeem Code (không bắt buộc)</h3><p class=\"muted\">Người đổi mã sẽ nhận đúng thẻ được chọn, không phải thẻ ngẫu nhiên.</p><input id=\"codeCardSearch\" placeholder=\"Tìm thẻ theo tên hoặc card ID...\"><div class=\"pair\"><select id=\"codeCardPack\"><option value=\"\">Tất cả chủ đề</option><option value=\"pokemon\">Pokémon</option><option value=\"football\">Football</option><option value=\"meme\">Meme</option><option value=\"basketball\">Basketball</option><option value=\"anime_heroes\">Anime Heroes</option><option value=\"supercar\">Supercar</option></select><select id=\"codeCardRarity\"><option value=\"\">Tất cả độ hiếm</option><option>Common</option><option>Uncommon</option><option>Rare</option><option>Epic</option><option>Legendary</option><option>Mythic</option><option>Divine</option><option>Secret</option><option>Celestival</option><option>Transcendent</option><option>Limited</option></select></div><select id=\"codeCardSelect\" class=\"cardSelect\" size=\"6\"><option value=\"\">Không tặng thẻ</option></select><div id=\"codeCardPreview\" class=\"cardPreview\">Chưa chọn thẻ.</div><button class=\"secondary\" type=\"button\" data-clear-card=\"code\">Bỏ chọn thẻ</button></div>\n<div class=\"pair\"><div><label>Tổng lượt dùng (trống = không giới hạn)</label><input id=\"codeMaxUses\" type=\"number\" min=\"1\" max=\"1000000\" step=\"1\" placeholder=\"100\"></div><div><label>Hết hạn</label><input id=\"codeExpiry\" type=\"datetime-local\"></div></div><div class=\"check\"><input id=\"codeActivate\" type=\"checkbox\"><label for=\"codeActivate\">Kích hoạt ngay</label></div><button>Tạo Redeem Code</button></form><div id=\"codeStatus\" class=\"status\">Sau khi tạo, mã và danh sách phần thưởng sẽ hiển thị rõ ở mục Redeem Codes.</div></section>\n<section id=\"announcementPanel\" class=\"panel anchorPanel\"><h2>📢 Server Announcement</h2><form id=\"announcementForm\"><label>Tiêu đề</label><input id=\"announcementTitle\" required maxlength=\"100\"><label>Nội dung</label><textarea id=\"announcementBody\" required maxlength=\"2000\"></textarea><div class=\"pair announcementSchedule\"><div><label>Bắt đầu (giờ Việt Nam · Asia/Ho_Chi_Minh)</label><input id=\"announcementStart\" type=\"datetime-local\"></div><div><label>Kết thúc (để trống = không tự ẩn)</label><input id=\"announcementEnd\" type=\"datetime-local\"></div></div><div class=\"check\"><input id=\"announcementPublish\" type=\"checkbox\"><label for=\"announcementPublish\">Kích hoạt lịch (đến giờ bắt đầu sẽ tự hiện)</label></div><div class=\"pair\"><button id=\"announcementSubmitButton\">Tạo thông báo</button><button id=\"announcementCancelEdit\" class=\"secondary\" type=\"button\" hidden>Hủy sửa</button></div></form><div id=\"announcementStatus\" class=\"status\">Lịch được máy chủ đối chiếu theo giờ Việt Nam; không cần mở Admin. Tới giờ bắt đầu sẽ hiện, tới giờ kết thúc sẽ tự ẩn.</div></section>\n\n<section id=\"eventsPanel\" class=\"panel anchorPanel\">\n <h2>📅 Event Operations · Sự kiện toàn server</h2>\n <p class=\"muted\">Tạo lịch sự kiện theo giờ máy chủ; mỗi tài khoản chỉ nhận phần thưởng một lần. Có thể lưu bản nháp, phát hành, tạm dừng hoặc sửa lịch.</p>\n <form id=\"eventForm\">\n  <label>Tên sự kiện</label><input id=\"eventTitle\" maxlength=\"100\" required placeholder=\"UPO WINTER FESTIVAL\">\n  <label>Mô tả</label><textarea id=\"eventBody\" maxlength=\"2000\" placeholder=\"Thông tin sự kiện hiển thị cho người chơi\"></textarea>\n  <div class=\"pair\"><div><label>Loại sự kiện</label><input id=\"eventType\" maxlength=\"40\" value=\"general\"></div><div><label>Theme key</label><input id=\"eventTheme\" maxlength=\"40\" value=\"general\"></div></div>\n  <div class=\"pair\"><div><label>Banner Emoji</label><input id=\"eventEmoji\" maxlength=\"12\" value=\"🎉\"></div><div class=\"check\"><input id=\"eventPublish\" type=\"checkbox\"><label for=\"eventPublish\">Phát hành sự kiện</label></div></div>\n  <label>Season liên kết</label><select id=\"eventSeasonId\"><option value=\"\">Không thuộc Season</option></select><div class=\"pair eventSchedule\"><div><label>Bắt đầu (giờ Việt Nam)</label><input id=\"eventStart\" type=\"datetime-local\" required></div><div><label>Kết thúc (giờ Việt Nam)</label><input id=\"eventEnd\" type=\"datetime-local\" required></div></div>\n  <div class=\"pair\"><div><label>Coins thưởng</label><input id=\"eventCoins\" type=\"number\" min=\"0\" max=\"999999999999999\" value=\"0\"></div><div><label>Diamonds thưởng</label><input id=\"eventDiamonds\" type=\"number\" min=\"0\" max=\"999999999999999\" value=\"0\"></div></div>\n  <label>Premium Tickets thưởng</label><input id=\"eventTickets\" type=\"number\" min=\"0\" max=\"999999999\" value=\"0\">\n  <label>Card ID thưởng (không bắt buộc)</label><input id=\"eventCardId\" maxlength=\"16\" placeholder=\"Ví dụ: ABC-001\">\n  <div class=\"pair\"><button id=\"eventSubmit\">Tạo sự kiện</button><button id=\"eventCancelEdit\" type=\"button\" class=\"secondary\" hidden>Hủy sửa</button></div>\n </form>\n <div class=\"status\" id=\"eventStatus\">Thưởng được cấp từ máy chủ, không lấy kết quả do trình duyệt tự gửi.</div>\n <h3>Sự kiện đã tạo</h3><div id=\"eventList\"></div>\n</section>\n<section id=\"economyPanel\" class=\"panel anchorPanel\">\n <h2>💹 Economy Control · Nền kinh tế toàn game</h2>\n <p class=\"muted\">Điều chỉnh giá 7 chủ đề. Rainbow là bundle đặc biệt gồm đúng 10 thẻ cố định đã công bố, không có tỷ lệ rút thẻ riêng và không có Premium. Giá Rainbow phải cao hơn Premium Pack đắt nhất; Admin vẫn được điều chỉnh giá trong giới hạn này. Hai bảng Drop Rate chỉ áp dụng sáu pack chủ đề gốc. Mỗi lần lưu tạo Revision mới.</p>\n <div class=\"status\" id=\"economyEnvironment\">Đang tải cấu hình...</div>\n <h3>Giá pack (Coins)</h3><div id=\"economyPrices\" class=\"uo-admin-two-panels\"></div>\n <div class=\"pair\"><div><label>Hệ số Premium</label><input id=\"premiumMultiplier\" type=\"number\" min=\"1\" max=\"5\" step=\"0.05\"></div><div><label>Giảm giá Premium x5 (%)</label><input id=\"premiumDiscount5\" type=\"number\" min=\"0\" max=\"50\" step=\"0.1\"></div></div>\n <label>Giảm giá Premium x10 (%)</label><input id=\"premiumDiscount10\" type=\"number\" min=\"0\" max=\"50\" step=\"0.1\">\n <h3>Standard Drop Rate · 6 pack gốc (%)</h3><div id=\"standardWeights\" class=\"uo-admin-weight-grid\"></div>\n <h3>Premium Drop Rate · 6 pack gốc (%)</h3><div id=\"premiumWeights\" class=\"uo-admin-weight-grid\"></div>\n <div class=\"pair\"><button id=\"saveEconomy\">Lưu cấu hình kinh tế</button><button id=\"reloadEconomy\" type=\"button\" class=\"secondary\">Tải lại</button></div>\n <div class=\"status\" id=\"economyStatus\">Hai bảng tỷ lệ chỉ áp dụng 6 pack gốc. Rainbow luôn cấp đúng 10 thẻ cố định đã công bố.</div>\n</section>\n\\n<section id=\"historyPanel\" class=\"panel anchorPanel\"><h2>📜 Admin History</h2><button id=\"historyRefresh\" class=\"secondary\">Tải lịch sử</button><div id=\"historyList\"></div></section>\n</div>\n<div class=\"grid\"><section id=\"giftListPanel\" class=\"panel anchorPanel\"><h2>📦 Quà đã tạo</h2><div id=\"giftList\"></div></section><section id=\"codeListPanel\" class=\"panel anchorPanel\"><h2>🧾 Danh sách Redeem Code</h2><p class=\"muted\">Mỗi thẻ hiển thị đầy đủ code, phần thưởng, lượt đã dùng và trạng thái.</p><div id=\"codeList\"></div></section><section id=\"announcementListPanel\" class=\"panel anchorPanel\"><h2>📢 Thông báo đã tạo</h2><div id=\"announcementList\"></div></section></div>\n</section><p class=\"muted\">Secret Key chỉ nằm trên backend Render. Không cộng tiền hoặc cấp thẻ từ trình duyệt; quyền Admin được xác minh lại ở server.</p></main>\n<script>\n(function(){\n const $=id=>document.getElementById(id),tokenKey=\"upo_admin_access_token\",refreshKey=\"upo_admin_refresh_token\";let token=sessionStorage.getItem(tokenKey)||\"\",cardCatalog=[],editingAnnouncementId=null;\n function msg(id,value,kind){$(id).textContent=value;$(id).className=\"status\"+(kind?\" \"+kind:\"\");}\n function date(id){const v=$(id).value;return v?new Date(v.length===16?v+':00+07:00':v).toISOString():null;}\n function dateInputValue(value){if(!value)return \"\";const local=new Date(value).toLocaleString(\"sv-SE\",{timeZone:\"Asia/Ho_Chi_Minh\"});return local.slice(0,16).replace(\" \",\"T\");}\n function resetAnnouncementEditor(){editingAnnouncementId=null;$(\"announcementForm\").reset();$(\"announcementSubmitButton\").textContent=\"Tạo thông báo\";$(\"announcementCancelEdit\").hidden=true;}\n function beginAnnouncementEdit(row){editingAnnouncementId=row.id;$(\"announcementTitle\").value=row.title||\"\";$(\"announcementBody\").value=row.body||\"\";$(\"announcementStart\").value=dateInputValue(row.starts_at);$(\"announcementEnd\").value=dateInputValue(row.ends_at);$(\"announcementPublish\").checked=!!row.is_published;$(\"announcementSubmitButton\").textContent=\"Lưu thay đổi\";$(\"announcementCancelEdit\").hidden=false;$(\"announcementPanel\").scrollIntoView({behavior:\"smooth\",block:\"start\"});msg(\"announcementStatus\",\"Đang sửa: \"+row.title+\" · Chỉnh nội dung, lịch hoặc trạng thái rồi nhấn Lưu thay đổi.\",\"good\");}\n function rewards(prefix){return {coins:Number($(prefix+\"Coins\").value||0),diamonds:Number($(prefix+\"Diamonds\").value||0),premium_tickets:Number($(prefix+\"Tickets\").value||0)};}\n function clear(){token=\"\";sessionStorage.removeItem(tokenKey);sessionStorage.removeItem(refreshKey);}\n function showLogin(error){$(\"dashboard\").classList.add(\"hidden\");$(\"login\").classList.remove(\"hidden\");if(error)msg(\"loginStatus\",error,\"bad\");}\n async function api(path,options){options=options||{};options.headers=Object.assign({\"Content-Type\":\"application/json\",\"Authorization\":\"Bearer \"+token},options.headers||{});options.cache=\"no-store\";const r=await fetch(path,options);const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||\"Yêu cầu thất bại (\"+r.status+\").\");return d;}\n function rewardText(r){r=r||{};const bits=[];if(Number(r.coins)>0)bits.push(Number(r.coins).toLocaleString(\"vi-VN\")+\" Xu\");if(Number(r.diamonds)>0)bits.push(Number(r.diamonds).toLocaleString(\"vi-VN\")+\" 💎\");if(Number(r.premium_tickets)>0)bits.push(Number(r.premium_tickets).toLocaleString(\"vi-VN\")+\" Vé Premium\");if(r.card)bits.push(\"🎴 \"+(r.card.emoji||\"\")+\" \"+r.card.name+\" [\"+r.card.card_id+\"] · \"+r.card.rarity+\" · \"+r.card.pack_name+\" · POWER \"+r.card.base_power);return bits.join(\" + \")||\"Chưa có phần thưởng\";}\n function selectedCardId(prefix){return $(prefix+\"CardSelect\").value||\"\";}\n function cardPreview(prefix){const id=selectedCardId(prefix),card=cardCatalog.find(x=>x.card_id===id);$(prefix+\"CardPreview\").textContent=card?\"Đã chọn: \"+card.emoji+\" \"+card.name+\" · \"+card.card_id+\" · \"+card.rarity+\" · \"+card.pack_name+(card.is_custom_card?\" · 🃏 CARD CREATOR · POWER \"+card.power:\"\"):\"Chưa chọn thẻ.\";}\n function populateCardSelect(prefix){const search=$(prefix+\"CardSearch\").value.trim().toLocaleLowerCase(\"vi\"),pack=$(prefix+\"CardPack\").value,rarity=$(prefix+\"CardRarity\").value,select=$(prefix+\"CardSelect\"),previous=select.value;const filtered=cardCatalog.filter(c=>(!pack||c.pack_key===pack)&&(!rarity||c.rarity===rarity)&&(!search||(c.name+\" \"+c.card_id+\" \"+c.pack_name+\" \"+c.rarity).toLocaleLowerCase(\"vi\").includes(search)));select.replaceChildren();const none=document.createElement(\"option\");none.value=\"\";none.textContent=\"— Không tặng thẻ —\";select.appendChild(none);filtered.forEach(c=>{const opt=document.createElement(\"option\");opt.value=c.card_id;opt.textContent=c.card_id+\" · \"+c.emoji+\" \"+c.name+\" · \"+c.rarity+\" · \"+c.pack_name+(c.is_custom_card?\" · 🃏 CARD CREATOR · POWER \"+c.power:\"\");select.appendChild(opt);});if(filtered.some(c=>c.card_id===previous))select.value=previous;cardPreview(prefix);}\n async function loadCardCatalog(){try{const d=await api(\"/api/admin/cards\");cardCatalog=d.items||[];const baseTotal=Number(d.base_total)||Math.max(0,cardCatalog.length-(Number(d.custom_total)||0)),customTotal=Number(d.custom_total)||0;$(\"catalogStatus\").textContent=\"Danh mục đã tải: \"+cardCatalog.length+\" thẻ (\"+baseTotal+\" thẻ gốc + \"+customTotal+\" Card Creator).\";populateCardSelect(\"gift\");populateCardSelect(\"code\");}catch(e){$(\"catalogStatus\").textContent=\"Không tải được danh mục thẻ: \"+e.message;}}\nfunction showDashboard(d){if(!d||!d.isAdmin){clear();showLogin(\"Tài khoản chưa có quyền Admin trong admin_roles.\");return;}$(\"login\").classList.add(\"hidden\");$(\"dashboard\").classList.remove(\"hidden\");$(\"welcome\").textContent=d.role===\"owner\"?\"Xin chào, Owner!\":\"Xin chào, Admin!\";$(\"rolePill\").textContent=String(d.role).toUpperCase();$(\"account\").textContent=d.user&&d.user.email?d.user.email:\"\";msg(\"accessStatus\",\"Quyền \"+String(d.role).toUpperCase()+\" đã được server xác minh.\",\"good\");}\n async function check(){const d=await api(\"/api/admin/me\");showDashboard(d);if(d.isAdmin){await loadCardCatalog();await loadAll();document.dispatchEvent(new Event(\"upo-admin-ready\"));}}\n async function login(email,password){const r=await fetch(\"/api/auth/login\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body:JSON.stringify({email,password}),cache:\"no-store\"});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||\"Đăng nhập thất bại.\");if(!d.access_token)throw Error(\"Supabase không trả access token.\");token=d.access_token;sessionStorage.setItem(tokenKey,token);if(d.refresh_token)sessionStorage.setItem(refreshKey,d.refresh_token);await check();}\n function addItem(root,title,detail,row,resource){const item=document.createElement(\"div\");item.className=\"item\";const strong=document.createElement(\"strong\");strong.textContent=title;item.appendChild(strong);const pre=document.createElement(\"pre\");pre.textContent=detail;item.appendChild(pre);if(resource){const button=document.createElement(\"button\");button.className=\"secondary\";button.textContent=resource.active?\"Tạm dừng\":\"Kích hoạt / Phát hành\";button.addEventListener(\"click\",async()=>{try{await api(resource.url,{method:\"PATCH\",body:JSON.stringify({active:!resource.active})});await loadAll();}catch(e){alert(e.message);}});item.appendChild(button);}root.appendChild(item);}\n function renderList(target,rows,titleKey,details,pathFor){const root=$(target);root.replaceChildren();if(!rows.length){root.textContent=\"Chưa có dữ liệu.\";return;}rows.forEach(row=>{const title=titleKey===\"code\"?\"🎟️ CODE: \"+row.code:(row[titleKey]||\"Mục\");const resource=pathFor?{url:pathFor(row),active:titleKey===\"code\"?row.is_active:row.is_published}:null;addItem(root,title,details(row),row,resource);const item=root.lastElementChild;if(titleKey===\"code\"){const copy=document.createElement(\"button\");copy.className=\"secondary\";copy.textContent=\"Sao chép Code\";copy.addEventListener(\"click\",async()=>{try{await navigator.clipboard.writeText(row.code);copy.textContent=\"Đã sao chép!\";}catch(e){copy.textContent=row.code;}});item.appendChild(copy);}if(target===\"announcementList\"){const edit=document.createElement(\"button\");edit.className=\"secondary\";edit.textContent=\"✏️ Sửa thông báo\";edit.addEventListener(\"click\",()=>beginAnnouncementEdit(row));item.appendChild(edit);const remove=document.createElement(\"button\");remove.className=\"secondary\";remove.textContent=\"🗑️ Xóa\";remove.addEventListener(\"click\",async()=>{if(!confirm(\"Xóa vĩnh viễn thông báo: \"+(row.title||\"\")+\"?\"))return;try{await api(\"/api/admin/announcements/\"+row.id,{method:\"DELETE\"});if(editingAnnouncementId===row.id)resetAnnouncementEditor();msg(\"announcementStatus\",\"Đã xóa thông báo: \"+row.title,\"good\");await loadAll();}catch(error){msg(\"announcementStatus\",error.message,\"bad\");}});item.appendChild(remove);}});}\n async function loadHistory(){const d=await api(\"/api/admin/history\");const root=$(\"historyList\");root.replaceChildren();(d.items||[]).forEach(row=>{const p=document.createElement(\"div\");p.className=\"item\";p.textContent=row.action+\" · \"+row.target_type+\" · \"+row.created_at+\" · \"+JSON.stringify(row.details);root.appendChild(p);});if(!root.children.length)root.textContent=\"Chưa có hoạt động quản trị.\";}\n async function loadAll(){try{const [g,c,a]=await Promise.all([api(\"/api/admin/gifts\"),api(\"/api/admin/codes\"),api(\"/api/admin/announcements\")]);renderList(\"giftList\",g.items||[],\"title\",r=>\"Trạng thái: \"+(r.is_published?\"Đã phát hành\":\"Bản nháp\")+\"\\nPhần thưởng: \"+rewardText(r.rewards)+\"\\nLời nhắn: \"+(r.message||\"—\")+\"\\nTạo: \"+r.created_at,r=>\"/api/admin/gifts/\"+r.id+\"/publish\");renderList(\"codeList\",c.items||[],\"code\",r=>\"MÃ REDEEM: \"+r.code+\"\\nNHẬN ĐƯỢC: \"+rewardText(r.rewards)+\"\\nTrạng thái: \"+(r.is_active?\"Đang hoạt động\":\"Tạm dừng\")+\"\\nLượt dùng: \"+r.uses_count+\"/\"+(r.max_uses===null?\"Không giới hạn\":r.max_uses)+\"\\nHết hạn: \"+(r.expires_at||\"Không đặt\"),r=>\"/api/admin/codes/\"+r.id+\"/status\");renderList(\"announcementList\",a.items||[],\"title\",r=>{const now=Date.now(),start=r.starts_at?new Date(r.starts_at).getTime():0,end=r.ends_at?new Date(r.ends_at).getTime():Infinity;const status=!r.is_published?\"Tạm dừng / Bản nháp\":now<start?\"Đã lên lịch\":now>=end?\"Đã kết thúc\":\"Đang hiển thị\";const fmt=v=>v?new Date(v).toLocaleString(\"vi-VN\",{timeZone:\"Asia/Ho_Chi_Minh\"}):\"Không đặt\";return \"Trạng thái: \"+status+\"\\nBắt đầu: \"+fmt(r.starts_at)+\"\\nKết thúc: \"+fmt(r.ends_at)+\"\\nNội dung: \"+r.body;},r=>\"/api/admin/announcements/\"+r.id+\"/publish\");await loadHistory();}catch(e){msg(\"accessStatus\",e.message,\"bad\");}}\n $(\"loginForm\").addEventListener(\"submit\",async e=>{e.preventDefault();$(\"loginButton\").disabled=true;msg(\"loginStatus\",\"Đang xác thực...\");try{await login($(\"email\").value.trim(),$(\"password\").value);$(\"password\").value=\"\";}catch(err){clear();msg(\"loginStatus\",err.message,\"bad\");}finally{$(\"loginButton\").disabled=false;}});\n $(\"logoutButton\").addEventListener(\"click\",async()=>{try{await api(\"/api/auth/logout\",{method:\"POST\"});}catch(e){}clear();showLogin(\"Đã đăng xuất.\");$(\"password\").value=\"\";});\n $(\"refreshButton\").addEventListener(\"click\",()=>loadAll());$(\"historyRefresh\").addEventListener(\"click\",()=>loadHistory());document.addEventListener(\"upo-admin-card-catalog-changed\",()=>loadCardCatalog().catch(e=>{$(\"catalogStatus\").textContent=\"Không thể cập nhật danh mục thẻ: \"+e.message;}));\n [\"gift\",\"code\"].forEach(prefix=>{[\"Search\",\"Pack\",\"Rarity\"].forEach(suffix=>$(prefix+\"Card\"+suffix).addEventListener(\"input\",()=>populateCardSelect(prefix)));$(prefix+\"CardSelect\").addEventListener(\"change\",()=>cardPreview(prefix));});\n document.querySelectorAll(\"[data-clear-card]\").forEach(button=>button.addEventListener(\"click\",()=>{const prefix=button.dataset.clearCard;$(prefix+\"CardSelect\").value=\"\";cardPreview(prefix);}));\n document.querySelectorAll(\"[data-jump]\").forEach(button=>button.addEventListener(\"click\",()=>$(button.dataset.jump).scrollIntoView({behavior:\"smooth\",block:\"start\"})));\n $(\"giftForm\").addEventListener(\"submit\",async e=>{e.preventDefault();try{const body={title:$(\"giftTitle\").value.trim(),message:$(\"giftMessage\").value.trim(),rewards:rewards(\"gift\"),card_id:selectedCardId(\"gift\"),starts_at:date(\"giftStart\"),ends_at:date(\"giftEnd\"),publish:$(\"giftPublish\").checked};const d=await api(\"/api/admin/gifts\",{method:\"POST\",body:JSON.stringify(body)});msg(\"giftStatus\",\"Đã tạo quà: \"+d.item.title+\"\\nPhần thưởng: \"+rewardText(d.item.rewards),\"good\");e.target.reset();$(\"giftCoins\").value=$(\"giftDiamonds\").value=$(\"giftTickets\").value=\"0\";populateCardSelect(\"gift\");await loadAll();}catch(err){msg(\"giftStatus\",err.message,\"bad\");}});\n $(\"codeForm\").addEventListener(\"submit\",async e=>{e.preventDefault();try{const body={code:$(\"codeValue\").value.trim(),rewards:rewards(\"code\"),card_id:selectedCardId(\"code\"),max_uses:$(\"codeMaxUses\").value?Number($(\"codeMaxUses\").value):null,expires_at:date(\"codeExpiry\"),activate:$(\"codeActivate\").checked};const d=await api(\"/api/admin/codes\",{method:\"POST\",body:JSON.stringify(body)});msg(\"codeStatus\",\"ĐÃ TẠO CODE: \"+d.item.code+\"\\nNGƯỜI CHƠI NHẬN: \"+rewardText(d.item.rewards),\"good\");e.target.reset();$(\"codeCoins\").value=$(\"codeDiamonds\").value=$(\"codeTickets\").value=\"0\";populateCardSelect(\"code\");await loadAll();}catch(err){msg(\"codeStatus\",err.message,\"bad\");}});\n $(\"announcementForm\").addEventListener(\"submit\",async e=>{e.preventDefault();try{const body={title:$(\"announcementTitle\").value.trim(),body:$(\"announcementBody\").value.trim(),starts_at:date(\"announcementStart\"),ends_at:date(\"announcementEnd\"),publish:$(\"announcementPublish\").checked};const editing=!!editingAnnouncementId;const endpoint=editing?\"/api/admin/announcements/\"+editingAnnouncementId:\"/api/admin/announcements\";const d=await api(endpoint,{method:editing?\"PATCH\":\"POST\",body:JSON.stringify(body)});msg(\"announcementStatus\",(editing?\"Đã lưu thay đổi: \":\"Đã tạo thông báo: \")+d.item.title,\"good\");resetAnnouncementEditor();await loadAll();}catch(err){msg(\"announcementStatus\",err.message,\"bad\");}});\n $(\"announcementCancelEdit\").addEventListener(\"click\",()=>{resetAnnouncementEditor();msg(\"announcementStatus\",\"Đã hủy chế độ sửa thông báo.\",\"\");});\n if(token)check().catch(err=>{clear();showLogin(err.message);});\n})();\n</script>\n<script>\n(function(){\n const $=id=>document.getElementById(id),tokenKey=\"upo_admin_access_token\";\n let editingEventId=null,loadedToken=\"\";\n const packKeys={pokemon:\"Pokémon\",football:\"Football\",meme:\"Meme\",basketball:\"Basketball\",anime_heroes:\"Anime Heroes\",supercar:\"Supercar\",rainbow:\"Rainbow\"};\n const rarities=[\"Common\",\"Uncommon\",\"Rare\",\"Epic\",\"Legendary\",\"Mythic\",\"Divine\",\"Secret\",\"Celestival\",\"Transcendent\",\"Limited\"];\n const fmt=n=>Number(n||0).toLocaleString(\"vi-VN\");\n const show=(id,text,bad)=>{const node=$(id);node.textContent=text;node.className=\"status\"+(bad?\" bad\":\" good\");};\n async function api(path,options){const token=sessionStorage.getItem(tokenKey)||\"\";if(!token)throw Error(\"Phiên Admin đã hết hạn. Hãy đăng nhập lại.\");options=options||{};options.headers=Object.assign({\"Content-Type\":\"application/json\",\"Authorization\":\"Bearer \"+token},options.headers||{});options.cache=\"no-store\";const response=await fetch(path,options);const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.error||\"Yêu cầu thất bại (\"+response.status+\").\");return data;}\n function iso(id){const value=$(id).value;return value?new Date(value+\":00+07:00\").toISOString():null;}\n function localDate(value){if(!value)return \"\";return new Date(value).toLocaleString(\"sv-SE\",{timeZone:\"Asia/Ho_Chi_Minh\"}).slice(0,16).replace(\" \",\"T\");}\n function resetEvent(){editingEventId=null;$(\"eventForm\").reset();$(\"eventType\").value=\"general\";$(\"eventTheme\").value=\"general\";$(\"eventEmoji\").value=\"🎉\";$(\"eventCoins\").value=$(\"eventDiamonds\").value=$(\"eventTickets\").value=\"0\";$(\"eventSubmit\").textContent=\"Tạo sự kiện\";$(\"eventCancelEdit\").hidden=true;}\n function rewardText(r){const a=[];if(Number(r?.coins))a.push(fmt(r.coins)+\" Coins\");if(Number(r?.diamonds))a.push(fmt(r.diamonds)+\" Diamonds\");if(Number(r?.premium_tickets))a.push(fmt(r.premium_tickets)+\" Vé Premium\");if(r?.card)a.push(\"🎴 \"+(r.card.name||r.card.card_id)+\" · \"+r.card.rarity);return a.join(\" + \")||\"Chưa có phần thưởng\";}\n function statusOf(row){const now=Date.now(),start=new Date(row.starts_at).getTime(),end=new Date(row.ends_at).getTime();return !row.is_published?\"Tạm dừng\":now<start?\"Đã lên lịch\":now>=end?\"Đã kết thúc\":\"ĐANG DIỄN RA\";}\n async function loadEvents(){const data=await api(\"/api/admin/events\"),root=$(\"eventList\");root.replaceChildren();(data.items||[]).forEach(row=>{const box=document.createElement(\"div\");box.className=\"item\";const title=document.createElement(\"strong\");title.textContent=(row.banner_emoji||\"🎉\")+\" \"+row.title;const detail=document.createElement(\"pre\");detail.textContent=\"Trạng thái: \"+statusOf(row)+\"\\n\"+new Date(row.starts_at).toLocaleString(\"vi-VN\",{timeZone:\"Asia/Ho_Chi_Minh\"})+\" → \"+new Date(row.ends_at).toLocaleString(\"vi-VN\",{timeZone:\"Asia/Ho_Chi_Minh\"})+\"\\n\"+(row.event_type||\"general\")+\" · \"+(row.theme_key||\"general\")+\"\\nThưởng: \"+rewardText(row.rewards)+\"\\n\"+(row.body||\"\");box.append(title,detail);const edit=document.createElement(\"button\");edit.className=\"secondary\";edit.textContent=\"✏️ Sửa\";edit.addEventListener(\"click\",()=>{editingEventId=row.id;$(\"eventTitle\").value=row.title||\"\";$(\"eventBody\").value=row.body||\"\";$(\"eventType\").value=row.event_type||\"general\";$(\"eventTheme\").value=row.theme_key||\"general\";$(\"eventEmoji\").value=row.banner_emoji||\"🎉\";$(\"eventStart\").value=localDate(row.starts_at);$(\"eventEnd\").value=localDate(row.ends_at);$(\"eventPublish\").checked=!!row.is_published;$(\"eventCoins\").value=Number(row.rewards?.coins||0);$(\"eventDiamonds\").value=Number(row.rewards?.diamonds||0);$(\"eventTickets\").value=Number(row.rewards?.premium_tickets||0);$(\"eventCardId\").value=row.rewards?.card?.card_id||\"\";$(\"eventSeasonId\").value=row.season_id||\"\";$(\"eventSubmit\").textContent=\"Lưu thay đổi\";$(\"eventCancelEdit\").hidden=false;$(\"eventsPanel\").scrollIntoView({behavior:\"smooth\",block:\"start\"});});const toggle=document.createElement(\"button\");toggle.className=\"secondary\";toggle.textContent=row.is_published?\"⏸ Tạm dừng\":\"▶ Phát hành\";toggle.addEventListener(\"click\",async()=>{toggle.disabled=true;try{await api(\"/api/admin/events/\"+row.id+\"/publish\",{method:\"PATCH\",body:JSON.stringify({active:!row.is_published})});await loadEvents();}catch(error){show(\"eventStatus\",error.message,true);toggle.disabled=false;}});box.append(edit,toggle);root.appendChild(box);});if(!root.children.length)root.textContent=\"Chưa tạo sự kiện nào.\";$(\"economyEnvironment\").textContent=\"Môi trường sự kiện: \"+String(data.environment||\"unknown\").toUpperCase();}\n function weightEditor(rootId,prefix,weights){const root=$(rootId);root.replaceChildren();rarities.forEach(name=>{const box=document.createElement(\"div\");box.className=\"economyWeight\";const label=document.createElement(\"label\");label.textContent=name;label.htmlFor=prefix+\"-\"+name;const input=document.createElement(\"input\");input.type=\"number\";input.min=\"0\";input.max=\"100\";input.step=\"0.001\";input.id=prefix+\"-\"+name;input.dataset.rarity=name;input.value=Number(weights[name]);box.append(label,input);root.appendChild(box);});}\n function renderEconomy(e){$(\"economyEnvironment\").textContent=\"Môi trường: \"+String(e.environment||\"unknown\").toUpperCase()+\" · Revision \"+e.revision+\" · \"+(e.updated_at||\"\");const root=$(\"economyPrices\");root.replaceChildren();Object.entries(packKeys).forEach(([key,label])=>{const row=document.createElement(\"div\");row.className=\"uo-admin-econ-row\";const title=document.createElement(\"b\");title.textContent=label;const input=document.createElement(\"input\");input.type=\"number\";input.min=\"1\";input.max=\"1000000000\";input.step=\"1\";input.id=\"price-\"+key;input.value=e.pack_prices[key];row.append(title,input);root.appendChild(row);});$(\"premiumMultiplier\").value=e.premium_multiplier;$(\"premiumDiscount5\").value=Number(e.premium_discount_5)*100;$(\"premiumDiscount10\").value=Number(e.premium_discount_10)*100;weightEditor(\"standardWeights\",\"standard\",e.standard_weights);weightEditor(\"premiumWeights\",\"premium\",e.premium_weights);}\n function readWeights(prefix){const result={};document.querySelectorAll(\"#\"+prefix+\"Weights input\").forEach(input=>result[input.dataset.rarity]=Number(input.value));return result;}\n async function loadEconomy(){const d=await api(\"/api/admin/economy\");renderEconomy(d.economy);}\n async function boot(){const token=sessionStorage.getItem(tokenKey)||\"\";if(!token||token===loadedToken)return;loadedToken=token;try{await Promise.all([loadEvents(),loadEconomy()]);}catch(error){show(\"eventStatus\",error.message,true);show(\"economyStatus\",error.message,true);}}\n document.addEventListener(\"upo-admin-ready\",boot);\n if(sessionStorage.getItem(tokenKey))setTimeout(boot,0);\n $(\"eventForm\").addEventListener(\"submit\",async event=>{event.preventDefault();$(\"eventSubmit\").disabled=true;try{const body={title:$(\"eventTitle\").value.trim(),body:$(\"eventBody\").value.trim(),event_type:$(\"eventType\").value.trim(),theme_key:$(\"eventTheme\").value.trim(),banner_emoji:$(\"eventEmoji\").value.trim(),starts_at:iso(\"eventStart\"),ends_at:iso(\"eventEnd\"),rewards:{coins:Number($(\"eventCoins\").value||0),diamonds:Number($(\"eventDiamonds\").value||0),premium_tickets:Number($(\"eventTickets\").value||0)},card_id:$(\"eventCardId\").value.trim(),season_id:$(\"eventSeasonId\").value||null,publish:$(\"eventPublish\").checked};const editing=!!editingEventId;const data=await api(editing?\"/api/admin/events/\"+editingEventId:\"/api/admin/events\",{method:editing?\"PATCH\":\"POST\",body:JSON.stringify(body)});show(\"eventStatus\",(editing?\"Đã cập nhật: \":\"Đã tạo: \")+data.item.title+\" · \"+rewardText(data.item.rewards));resetEvent();await loadEvents();}catch(error){show(\"eventStatus\",error.message,true);}finally{$(\"eventSubmit\").disabled=false;}});\n $(\"eventCancelEdit\").addEventListener(\"click\",()=>{resetEvent();show(\"eventStatus\",\"Đã hủy sửa sự kiện.\");});\n $(\"saveEconomy\").addEventListener(\"click\",async()=>{$(\"saveEconomy\").disabled=true;try{const pack_prices={};Object.keys(packKeys).forEach(key=>pack_prices[key]=Number($(\"price-\"+key).value));const data=await api(\"/api/admin/economy\",{method:\"POST\",body:JSON.stringify({pack_prices,premium_multiplier:Number($(\"premiumMultiplier\").value),premium_discount_5:Number($(\"premiumDiscount5\").value)/100,premium_discount_10:Number($(\"premiumDiscount10\").value)/100,standard_weights:readWeights(\"standard\"),premium_weights:readWeights(\"premium\")})});renderEconomy(data.economy);show(\"economyStatus\",\"Đã lưu cấu hình thành công · Revision \"+data.economy.revision+\". Giá áp dụng cho Pack Shop và Pack Online; tỷ lệ chỉ áp dụng sáu pack gốc. Rainbow luôn cấp đúng 10 thẻ cố định.\");}catch(error){show(\"economyStatus\",error.message,true);}finally{$(\"saveEconomy\").disabled=false;}});\n $(\"reloadEconomy\").addEventListener(\"click\",async()=>{try{await loadEconomy();show(\"economyStatus\",\"Đã tải cấu hình hiện hành.\");}catch(error){show(\"economyStatus\",error.message,true);}});\n})();\n</script>\n\n<script>\n(function(){\n const $=id=>document.getElementById(id),tokenKey='upo_admin_access_token';\n const packNames={pokemon:'Pokémon',football:'Football',meme:'Meme',basketball:'Basketball',anime_heroes:'Anime Heroes',supercar:'Supercar',rainbow:'Rainbow'};\n const packKeys=Object.keys(packNames);let cards=[];\n const esc=value=>String(value??'').replace(/[&<>\"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[ch]));\n async function api(path,options={}){const token=sessionStorage.getItem(tokenKey)||'';if(!token)throw Error('Phiên Admin đã hết hạn. Hãy đăng nhập lại.');const headers=Object.assign({'Content-Type':'application/json','Authorization':'Bearer '+token},options.headers||{});const response=await fetch(path,{...options,headers,cache:'no-store'});const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.error||'Yêu cầu Card Creator thất bại ('+response.status+').');return data;}\n function editorStatus(text,bad=false){const el=$('ccEditorStatus');el.textContent=text;el.className='status'+(bad?' bad':' good');}\n function grantStatus(text,bad=false){const el=$('ccGrantStatus');el.textContent=text;el.className='status'+(bad?' bad':' good');}\n function selectedRules(){return packKeys.flatMap(key=>{const box=document.querySelector('[data-cc-pack=\"'+key+'\"]'),weight=document.querySelector('[data-cc-weight=\"'+key+'\"]');return box?.checked?[{pack_key:key,drop_weight:Number(weight?.value)}]:[];});}\n function syncPlaystyleControls(){const mode=$('ccPlaystyleMode').value,power=Number($('ccPower').value)||0;$('ccPlaystyleKey').disabled=mode==='none';$('ccPlaystyleHint').textContent=mode==='none'?'Thẻ không có Playstyle riêng.':(power>=400?'Đủ điều kiện Playstyle ở POWER hiện tại (≥400).':'Đã lưu cấu hình, nhưng chưa đủ điều kiện; cần POWER từ 400 trở lên.');}\n function preview(){const name=$('ccName').value.trim()||'CHƯA ĐẶT TÊN',emoji=$('ccEmoji').value.trim()||'🎴',rarity=$('ccRarity').value,power=Number($('ccPower').value)||0;$('ccPreview').innerHTML='<div class=\"cc-preview-icon\">'+esc(emoji)+'</div><b>'+esc(name)+'</b><span>'+esc(rarity)+' · POWER '+power+'</span>';syncPlaystyleControls();}\n function resetEditor(){$('customCardForm').reset();$('ccEditingId').value='';$('ccEmoji').value='🎴';$('ccPower').value='100';$('ccPlaystyleMode').value='none';$('ccPlaystyleKey').value='speed';$('ccCatalogPublished').checked=true;$('ccUpdateOwned').checked=false;$('ccUpdateOwnedWrap').hidden=true;$('ccSaveButton').textContent='✨ TẠO THẺ';$('ccCancelEdit').hidden=true;document.querySelectorAll('[data-cc-pack]').forEach(box=>{box.checked=false;const weight=document.querySelector('[data-cc-weight=\"'+box.dataset.ccPack+'\"]');if(weight){weight.disabled=true;weight.value='0.1';}});preview();}\n function editCard(card){$('ccEditingId').value=card.id;$('ccName').value=card.name;$('ccEmoji').value=card.emoji;$('ccRarity').value=card.rarity;$('ccPower').value=card.power;$('ccPack').value=card.pack_key;$('ccDescription').value=card.description||'';$('ccPlaystyleMode').value=card.playstyle_mode||'none';$('ccPlaystyleKey').value=card.playstyle_key||'speed';$('ccCatalogPublished').checked=!!card.catalog_published;$('ccUpdateOwned').checked=false;$('ccUpdateOwnedWrap').hidden=false;$('ccSaveButton').textContent='💾 LƯU THAY ĐỔI';$('ccCancelEdit').hidden=false;const rules=Array.isArray(card.pack_rules)?card.pack_rules:[];document.querySelectorAll('[data-cc-pack]').forEach(box=>{const rule=rules.find(item=>item.pack_key===box.dataset.ccPack);box.checked=!!rule;const weight=document.querySelector('[data-cc-weight=\"'+box.dataset.ccPack+'\"]');if(weight){weight.disabled=!rule;weight.value=rule?Number(rule.drop_weight):0.1;}});preview();editorStatus('Đang sửa '+card.card_id+'. Chọn cách áp dụng với các bản thẻ hiện tại.');$('customCardPanel').scrollIntoView({behavior:'smooth',block:'start'});}\n function renderCards(){const host=$('ccCardList');host.replaceChildren();if(!cards.length)host.textContent='Chưa có thẻ tùy chỉnh. Tạo thẻ đầu tiên ở biểu mẫu bên trái.';cards.forEach(card=>{const row=document.createElement('div');row.className='cc-card-row';const title=document.createElement('strong');title.textContent=card.emoji+' '+card.name+' · '+card.card_id;row.appendChild(title);const pre=document.createElement('pre');const packText=(card.pack_rules||[]).map(rule=>(packNames[rule.pack_key]||rule.pack_key)+' '+Number(rule.drop_weight).toFixed(4)+'%').join(' | ')||'Chưa cấu hình xuất hiện trong pack';const styleText=card.playstyle_mode==='none'?'None':(card.playstyle_mode==='fixed'?'Fixed':'Tendency')+' · '+String(card.playstyle_key||'').toUpperCase();pre.textContent=card.rarity+' · POWER '+card.power+'\\nPlaystyle: '+styleText+(card.playstyle_eligible?' · Đủ điều kiện':' · Chờ POWER 400')+'\\nDanh mục chung: '+(card.catalog_published?'Đã phát hành':'Ẩn')+'\\nPack: '+packText+'\\nTrạng thái: '+(card.is_active?'Đang hoạt động':'Tạm ngừng')+' · Version '+card.version+' · Cập nhật thẻ cũ đến '+card.update_existing_version;row.appendChild(pre);const actions=document.createElement('div');actions.className='cc-card-actions';const edit=document.createElement('button');edit.type='button';edit.className='secondary';edit.textContent='✏️ Chỉnh sửa';edit.addEventListener('click',()=>editCard(card));actions.appendChild(edit);const toggle=document.createElement('button');toggle.type='button';toggle.className='secondary';toggle.textContent=card.is_active?'⏸ Tạm ngừng':'▶ Kích hoạt';toggle.addEventListener('click',async()=>{toggle.disabled=true;try{await api('/api/admin/custom-cards/'+card.id+'/status',{method:'PATCH',body:JSON.stringify({active:!card.is_active})});await loadCards();document.dispatchEvent(new Event('upo-admin-card-catalog-changed'));}catch(e){editorStatus(e.message,true);}finally{toggle.disabled=false;}});actions.appendChild(toggle);row.appendChild(actions);host.appendChild(row);});const select=$('ccGrantCard'),old=select.value;select.replaceChildren();const empty=document.createElement('option');empty.value='';empty.textContent='— Chọn thẻ để trao —';select.appendChild(empty);cards.forEach(card=>{const option=document.createElement('option');option.value=card.id;option.textContent=card.card_id+' · '+card.emoji+' '+card.name+' · '+card.rarity;select.appendChild(option);});if(cards.some(card=>card.id===old))select.value=old;}\n async function loadCards(){const data=await api('/api/admin/custom-cards');cards=data.items||[];renderCards();}\n async function searchPlayers(){grantStatus('Đang tìm người chơi...');try{const data=await api('/api/admin/custom-cards/players?q='+encodeURIComponent($('ccPlayerQuery').value.trim()));const select=$('ccPlayerSelect');select.replaceChildren();const rows=data.items||[];const empty=document.createElement('option');empty.value='';empty.textContent=rows.length?'— Chọn người chơi —':'Không tìm thấy người chơi';select.appendChild(empty);rows.forEach(player=>{const option=document.createElement('option');option.value=player.id;option.textContent=(player.display_name||'UPO PLAYER')+' · '+player.id;select.appendChild(option);});grantStatus('Tìm thấy '+rows.length+' người chơi. Chọn đúng tài khoản trước khi trao.');}catch(error){grantStatus(error.message,true);}}\n $('customCardForm').addEventListener('submit',async event=>{event.preventDefault();const button=$('ccSaveButton');button.disabled=true;const id=$('ccEditingId').value;const body={name:$('ccName').value.trim(),emoji:$('ccEmoji').value.trim(),rarity:$('ccRarity').value,power:Number($('ccPower').value),pack_key:$('ccPack').value,description:$('ccDescription').value.trim(),playstyle_mode:$('ccPlaystyleMode').value,playstyle_key:$('ccPlaystyleMode').value==='none'?null:$('ccPlaystyleKey').value,catalog_published:$('ccCatalogPublished').checked,pack_rules:selectedRules(),apply_to_owned:$('ccUpdateOwned').checked};try{const data=await api(id?'/api/admin/custom-cards/'+id:'/api/admin/custom-cards',{method:id?'PATCH':'POST',body:JSON.stringify(body)});const update=data.ownership_update||{};editorStatus(id?'Đã cập nhật '+data.item.card_id+' · Version '+data.item.version+'. '+(data.apply_to_owned?'Đã cập nhật '+(update.online_inventory_updated||0)+' bản trong kho Online và '+(update.reward_receipts_updated||0)+' biên nhận; save trình duyệt cập nhật khi tải game lại.':'Chỉ áp dụng cho thẻ nhận sau này.'):'Đã tạo '+data.item.card_id+' và lưu vào kho Card Creator.');resetEditor();await loadCards();document.dispatchEvent(new Event('upo-admin-card-catalog-changed'));}catch(error){editorStatus(error.message,true);}finally{button.disabled=false;}});\n $('ccCancelEdit').addEventListener('click',()=>{resetEditor();editorStatus('Đã hủy chỉnh sửa.');});\n ['ccName','ccEmoji','ccRarity','ccPower'].forEach(id=>$(id).addEventListener('input',preview));\n $('ccPlaystyleMode').addEventListener('change',()=>{syncPlaystyleControls();preview();});\n document.querySelectorAll('[data-cc-pack]').forEach(box=>box.addEventListener('change',()=>{const weight=document.querySelector('[data-cc-weight=\"'+box.dataset.ccPack+'\"]');if(weight)weight.disabled=!box.checked;}));\n $('ccFindPlayer').addEventListener('click',searchPlayers);$('ccPlayerQuery').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();searchPlayers();}});\n $('ccGrantButton').addEventListener('click',async()=>{const cardId=$('ccGrantCard').value,userId=$('ccPlayerSelect').value,quantity=Number($('ccGrantQuantity').value||1);if(!cardId||!userId){grantStatus('Hãy chọn thẻ và người chơi trước khi trao.',true);return;}if(!Number.isInteger(quantity)||quantity<1||quantity>10){grantStatus('Số lượng phải từ 1 đến 10.',true);return;}const button=$('ccGrantButton');button.disabled=true;try{const data=await api('/api/admin/custom-cards/'+cardId+'/grant',{method:'POST',body:JSON.stringify({user_id:userId,quantity})});grantStatus('✅ Đã trao '+data.granted+' bản '+data.card_id+' cho '+data.player.display_name+'. Thẻ đã gửi đến kho game và Online.');}catch(error){grantStatus(error.message,true);}finally{button.disabled=false;}});\n document.addEventListener('upo-admin-ready',()=>loadCards().catch(error=>editorStatus(error.message,true)));if(sessionStorage.getItem(tokenKey))loadCards().catch(()=>{});resetEditor();\n})();\n</script>\n</body></html>"


const CUSTOM_CARD_RARITIES = ['Common','Uncommon','Rare','Epic','Legendary','Mythic','Divine','Secret','Celestival','Transcendent','Limited'];
const CUSTOM_CARD_PACK_NAMES = {
  pokemon: 'POKÉMON', football: 'FOOTBALL', meme: 'MEME',
  basketball: 'BASKETBALL', anime_heroes: 'ANIME HEROES', supercar: 'SUPERCAR', rainbow: 'RAINBOW'
};

function presentCustomCard(row) {
  if (!row) return null;
  return {
    id: row.id,
    card_id: row.card_id,
    name: row.name,
    emoji: row.emoji,
    rarity: row.rarity,
    power: Number(row.power),
    pack_key: row.pack_key,
    description: row.description || '',
    playstyle_mode: row.playstyle_mode || 'none',
    playstyle_key: row.playstyle_key || null,
    playstyle_eligible: Number(row.power) >= 400 && (row.playstyle_mode || 'none') !== 'none',
    catalog_published: row.include_in_catalog === true,
    pack_rules: Array.isArray(row.pack_rules) ? row.pack_rules : [],
    is_active: row.is_published === true,
    version: Math.max(1, Number(row.revision) || 1),
    update_existing_version: Math.max(1, Number(row.update_existing_version) || 1),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null
  };
}

function customCardDbPayload(card, extra = {}) {
  const packKeys = card.pack_rules.map(rule => rule.pack_key);
  const maxDropWeight = card.pack_rules.length
    ? Math.max(...card.pack_rules.map(rule => Number(rule.drop_weight) || 0))
    : 0.01;
  return {
    ...extra,
    name: card.name,
    emoji: card.emoji,
    rarity: card.rarity,
    power: card.power,
    pack_key: card.pack_key,
    description: card.description,
    playstyle_mode: card.playstyle_mode,
    playstyle_key: card.playstyle_key,
    include_in_catalog: card.catalog_published,
    include_in_pack: packKeys.length > 0,
    pack_keys: packKeys,
    pack_rules: card.pack_rules,
    drop_weight: Math.max(0.01, maxDropWeight)
  };
}

async function loadCustomPackDraws(packKey) {
  try {
    const rows = await supabaseRestRequest('upo_custom_cards', {
      select: 'card_id,name,emoji,rarity,power,pack_key,description,revision,pack_rules,playstyle_mode,playstyle_key',
      environment: 'eq.' + UPO_ENVIRONMENT,
      is_published: 'eq.true',
      include_in_pack: 'eq.true',
      limit: '1000'
    });
    const draws = [];
    for (const card of rows || []) {
      const rules = Array.isArray(card.pack_rules) ? card.pack_rules : [];
      for (const rule of rules) {
        if (rule && rule.pack_key === packKey && Number(rule.drop_weight) > 0) {
          draws.push({
            card_id: card.card_id,
            name: card.name,
            emoji: card.emoji,
            rarity: card.rarity,
            power: Number(card.power),
            description: card.description || '',
            version: Number(card.revision) || 1,
            pack_key: packKey,
            drop_weight: Number(rule.drop_weight),
            playstyle_mode: card.playstyle_mode || 'none',
            playstyle_key: card.playstyle_key || null,
            playstyle_eligible: Number(card.power) >= 400 && (card.playstyle_mode || 'none') !== 'none',
            is_active: true
          });
        }
      }
    }
    return draws;
  } catch (error) {
    if (/upo_custom_cards|schema cache|relation .* does not exist/i.test(String(error.message || ''))) return [];
    throw error;
  }
}

function normalizeCustomCardInput(body) {
  const name = cleanText(body.name, 60);
  const emoji = cleanText(body.emoji, 12, '🎴');
  const rarity = String(body.rarity || '');
  const power = Number(body.power);
  const packKey = String(body.pack_key || '');
  const description = cleanText(body.description, 240);
  if (!name) throw Object.assign(new Error('Tên thẻ không được để trống.'), { status: 400 });
  if (!CUSTOM_CARD_RARITIES.includes(rarity)) throw Object.assign(new Error('Độ hiếm của thẻ không hợp lệ.'), { status: 400 });
  if (!Number.isInteger(power) || power < 10 || power > 600) throw Object.assign(new Error('POWER phải là số nguyên từ 10 đến 600.'), { status: 400 });
  if (!Object.prototype.hasOwnProperty.call(CUSTOM_CARD_PACK_NAMES, packKey)) throw Object.assign(new Error('Hãy chọn một pack chủ đề mặc định hợp lệ.'), { status: 400 });
  const rawRules = Array.isArray(body.pack_rules) ? body.pack_rules : [];
  const seen = new Set();
  const packRules = rawRules.map((rule) => {
    const key = String(rule && rule.pack_key || '');
    const weight = Number(rule && rule.drop_weight);
    if (key === 'rainbow' || !Object.prototype.hasOwnProperty.call(CUSTOM_CARD_PACK_NAMES, key) ||
        !Number.isFinite(weight) || weight < 0.0001 || weight > 100 ||
        Number(weight.toFixed(4)) !== weight) {
      throw Object.assign(new Error('Rainbow là gói nội dung cố định; thẻ tùy chỉnh không thể thêm vào danh sách nội dung gói.'), { status: 400 });
    }
    if (seen.has(key)) throw Object.assign(new Error('Mỗi pack chỉ được cấu hình một lần cho mỗi thẻ.'), { status: 400 });
    seen.add(key);
    return { pack_key: key, drop_weight: Number(weight.toFixed(4)) };
  });
  return {
    name, emoji, rarity, power, pack_key: packKey, description,
    catalog_published: body.catalog_published === true,
    pack_rules: packRules,
    ...normalizeCustomCardPlaystyle(body, power)
  };
}

async function validateCustomCardProbabilities(rarity, packRules, excludeId = '') {
  if (!packRules.length) return;
  const rows = await supabaseRestRequest('upo_custom_cards', {
    select: 'id,rarity,is_published,pack_rules',
    environment: 'eq.' + UPO_ENVIRONMENT,
    is_published: 'eq.true',
    include_in_pack: 'eq.true',
    limit: '1000'
  });
  for (const rule of packRules) {
    const existingWeight = (rows || []).filter((row) =>
      row.id !== excludeId && row.is_published === true && row.rarity === rarity
    ).reduce((sum, row) => sum + (Array.isArray(row.pack_rules) ? row.pack_rules : [])
      .filter((entry) => entry && entry.pack_key === rule.pack_key)
      .reduce((total, entry) => total + (Number(entry.drop_weight) || 0), 0), 0);
    if (existingWeight + rule.drop_weight > 100.0000) {
      throw Object.assign(new Error(
        'Tổng tỷ lệ thẻ tùy chỉnh của pack ' + CUSTOM_CARD_PACK_NAMES[rule.pack_key] +
        ' ở độ hiếm ' + rarity + ' sẽ vượt 100% (đang có ' + existingWeight.toFixed(4) + '%).'
      ), { status: 400 });
    }
  }
}

async function nextCustomCardId() {
  // Card ID is unique across preview and production environments.
  const rows = await supabaseRestRequest('upo_custom_cards', {
    select: 'card_id', order: 'card_id.asc', limit: '1000'
  });
  const used = new Set((rows || []).map((row) => row.card_id));
  for (let number = 1; number <= 999; number += 1) {
    const cardId = 'CUS-' + String(number).padStart(3, '0');
    if (!used.has(cardId) && !ADMIN_CARD_CATALOG.has(cardId)) return cardId;
  }
  throw Object.assign(new Error('Đã dùng hết 999 Card ID tùy chỉnh. Hãy liên hệ hỗ trợ để mở rộng dải mã.'), { status: 409 });
}

async function getCustomCardById(id) {
  const rows = await supabaseRestRequest('upo_custom_cards', {
    id: 'eq.' + id,
    environment: 'eq.' + UPO_ENVIRONMENT,
    select: 'id,environment,card_id,name,emoji,rarity,power,pack_key,description,include_in_catalog,include_in_pack,pack_keys,pack_rules,drop_weight,is_published,revision,update_existing_version,playstyle_mode,playstyle_key,created_at,updated_at',
    limit: '1'
  });
  return (rows || [])[0] || null;
}

const adminOperations = makeOperations({
  json, adminJson, adminAudit, supabaseRestRequest, authenticatedSupabaseUser,
  readBody, cleanText, adminDate, environment: UPO_ENVIRONMENT
});

const server = http.createServer(async (req, res) => {
  try {
  // Serve the game from this server's own URL. Block cross-origin browser requests;
  // this is intentionally a LAN-hosted game, not an open public API.
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try { originHost = new URL(origin).host.toLowerCase(); } catch {}
    if (!originHost || originHost !== String(req.headers.host || '').toLowerCase()) {
      return json(res, 403, { error: 'Yêu cầu khác nguồn bị chặn. Hãy mở game từ chính địa chỉ máy chủ.' });
    }
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); }
  catch { return json(res, 400, { error: 'Đường dẫn không hợp lệ.' }); }

  if (await adminOperations.guard(req, res, url)) return;
  if (await adminOperations.handle(req, res, url)) return;

  // Basic crawl metadata for the public preview deployment.
  if (req.method === 'GET' && url.pathname === '/robots.txt') {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() === 'https' ? 'https' : 'http';
    let sitemapLine = '';
    try { if (host) sitemapLine = `Sitemap: ${proto}://${new URL(`${proto}://${host}`).host}/sitemap.xml\n`; } catch {}
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end(`User-agent: *\nAllow: /\n${sitemapLine}`);
  }

  if (req.method === 'GET' && url.pathname === '/sitemap.xml') {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() === 'https' ? 'https' : 'http';
    let loc;
    try { loc = `${proto}://${new URL(`${proto}://${host}`).host}/`; }
    catch { loc = '/'; }
    const safeLoc = loc.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${safeLoc}</loc></url></urlset>`;
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end(xml);
  }

  if (req.method === 'GET' && url.pathname === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    return res.end(adminOperations.renderAdminOperationsPage(ADMIN_HTML));
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ultimate_pack_opener.html')) {
    try {
      const html = fs.readFileSync(HTML_PATH);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch {
      return json(res, 500, { error: 'Không tìm thấy ultimate_pack_opener.html cạnh server.js.' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return json(res, 200, { ok: true, name: 'Ultimate Pack Opener', version: '13.1.3', supabaseConfigured: isSupabaseConfigured(), tournaments: tournaments.size, publicTournaments: [...tournaments.values()].filter(t => t.visibility === 'public' && t.status === 'registration').length, rooms: rooms.size, coopRooms: coopRooms.size, tradeRooms: tradeRooms.size, publicRooms: [...rooms.values()].filter(r => r.visibility === 'public' && r.status === 'waiting').length, publicCoopRooms: [...coopRooms.values()].filter(r => r.visibility === 'public' && r.status === 'waiting').length });
  }

  // Supabase server integration: keys stay on Render; users authenticate with their own Auth session.
  if (req.method === 'GET' && url.pathname === '/api/supabase/status') {
    if (!isSupabaseConfigured()) return json(res, 503, { ok: false, configured: false });
    let authStatus = 'unavailable';
    try {
      const check = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
        signal: AbortSignal.timeout(8000)
      });
      authStatus = check.ok ? 'connected' : 'error';
    } catch {}
    return json(res, authStatus === 'connected' ? 200 : 502, {
      ok: authStatus === 'connected',
      configured: true,
      auth: authStatus
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/supabase/public-config') {
    if (!isSupabaseConfigured()) return json(res, 503, { error: 'Supabase chưa được cấu hình đầy đủ.' });
    return json(res, 200, { ok: true, supabase_url: SUPABASE_URL, publishable_key: SUPABASE_PUBLISHABLE_KEY });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/recover') {
    if (rateLimited(req, 'supabase-recovery', 3, 15 * 60_000)) {
      return json(res, 429, { error: 'Bạn yêu cầu khôi phục quá nhanh. Hãy thử lại sau 15 phút nhé.' });
    }
    if (!isSupabaseConfigured()) return json(res, 503, { error: 'Supabase chưa được cấu hình đầy đủ trên máy chủ.' });

    const body = await readBody(req);
    const email = cleanText(body.email, 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json(res, 400, { error: 'Hãy nhập địa chỉ email hợp lệ.' });
    }

    let redirectTo;
    try {
      const publicUrl = new URL(PUBLIC_APP_URL);
      if (publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password) throw new Error('Invalid public URL');
      redirectTo = new URL('/?upo_recovery=1', publicUrl.origin).toString();
    } catch {
      return json(res, 503, { error: 'Máy chủ chưa đặt PUBLIC_APP_URL hợp lệ cho liên kết khôi phục mật khẩu.' });
    }

    const endpoint = new URL('/auth/v1/recover', SUPABASE_URL);
    endpoint.searchParams.set('redirect_to', redirectTo);
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      return json(res, 502, { error: 'Không thể kết nối Supabase để gửi email khôi phục.' });
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 429) {
        return json(res, 429, { error: 'Supabase đang giới hạn email khôi phục. Hãy thử lại sau.' });
      }
      const detail = String(payload.msg || payload.message || payload.error_description || '');
      if (response.status === 400 && /redirect|not allowed|allow.?list/i.test(detail)) {
        return json(res, 503, { error: 'Chưa cho phép URL Preview trong Supabase Auth → URL Configuration → Redirect URLs.' });
      }
      console.error('[UPO Password Recovery] Supabase HTTP', response.status);
      return json(res, 502, { error: 'Supabase chưa thể gửi email khôi phục lúc này.' });
    }

    // Always return the same result to avoid disclosing whether an email is registered.
    return json(res, 200, {
      ok: true,
      message: 'Nếu email có tài khoản UPO, hướng dẫn khôi phục đã được gửi. Hãy kiểm tra hộp thư và mục Spam.'
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/password/update') {
    if (rateLimited(req, 'supabase-password-update', 5, 15 * 60_000)) {
      return json(res, 429, { error: 'Bạn thử đổi mật khẩu quá nhiều lần. Hãy thử lại sau.' });
    }
    const accessToken = bearerToken(req);
    if (!accessToken) return json(res, 401, { error: 'Liên kết khôi phục không hợp lệ hoặc đã hết hạn.' });

    const body = await readBody(req);
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8 || password.length > 256) {
      return json(res, 400, { error: 'Mật khẩu mới cần có ít nhất 8 ký tự.' });
    }

    await supabaseAuthUser(accessToken);
    let response;
    try {
      response = await fetch(new URL('/auth/v1/user', SUPABASE_URL), {
        method: 'PUT',
        headers: {
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      return json(res, 502, { error: 'Không thể kết nối Supabase để cập nhật mật khẩu.' });
    }

    if (response.status === 401 || response.status === 403) {
      return json(res, 401, { error: 'Liên kết khôi phục không hợp lệ hoặc đã hết hạn. Hãy yêu cầu email mới.' });
    }
    if (response.status === 400 || response.status === 422) {
      return json(res, 400, { error: 'Mật khẩu mới chưa đáp ứng yêu cầu bảo mật của Supabase.' });
    }
    if (!response.ok) {
      console.error('[UPO Password Update] Supabase HTTP', response.status);
      return json(res, 502, { error: 'Supabase chưa thể cập nhật mật khẩu lúc này.' });
    }

    return json(res, 200, { ok: true, message: 'Mật khẩu đã được cập nhật.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/guest/migrate') {
    try {
      const targetUser = await authenticatedSupabaseUser(req);
      if (targetUser.is_anonymous !== false) {
        return json(res, 403, { error: 'Hãy đăng nhập vào tài khoản UPO có sẵn trước khi chuyển dữ liệu khách.' });
      }
      if (rateLimited(req, 'supabase-guest-migrate-target-v2', 8, 15 * 60_000, targetUser.id)) {
        return json(res, 429, { error: 'Tài khoản này vừa thực hiện chuyển dữ liệu. Hãy thử lại sau.' });
      }

      const body = await readBody(req);
      const guestToken = typeof body.guest_access_token === 'string' ? body.guest_access_token : '';
      if (!guestToken || guestToken.length > 8192) {
        return json(res, 400, { error: 'Phiên khách cần chuyển không hợp lệ hoặc đã hết hạn.' });
      }

      // Verify the source guest session independently. Never accept a client-supplied source user ID.
      const guestUser = await supabaseAuthUser(guestToken);
      if (guestUser.is_anonymous !== true || guestUser.id === targetUser.id) {
        return json(res, 403, { error: 'Không thể xác minh đúng cặp tài khoản khách và tài khoản đích.' });
      }
      if (rateLimited(req, 'supabase-guest-migrate-source-v2', 5, 15 * 60_000, guestUser.id)) {
        return json(res, 429, { error: 'Phiên khách này đã gửi yêu cầu chuyển dữ liệu gần đây.' });
      }

      let migration;
      try {
        migration = await supabaseRestRequest('rpc/upo_merge_anonymous_account_v1', {}, {
          method: 'POST',
          body: {
            p_source_user_id: guestUser.id,
            p_target_user_id: targetUser.id
          }
        });
      } catch (error) {
        const message = String(error.message || '');
        if (/upo_merge_anonymous_account_v1|schema cache|function .* does not exist/i.test(message)) {
          return json(res, 503, { error: 'Máy chủ dữ liệu chưa cài UPO Guest Account Merge V1. Chưa có dữ liệu nào bị chuyển.' });
        }
        if (/account_migration_already_used|upo_account_migrations_target_user_id_key|upo_account_migrations_pkey/i.test(message)) {
          return json(res, 409, { error: 'Tài khoản khách hoặc tài khoản đích đã được dùng trong một lần chuyển khác. UPO đã chặn để tránh nhân đôi dữ liệu.' });
        }
        throw error;
      }

      if (!migration || migration.ok !== true) {
        return json(res, 409, { error: 'UPO chưa xác nhận hoàn tất chuyển dữ liệu. Phiên khách vẫn được giữ nguyên.' });
      }
      return json(res, 200, {
        ok: true,
        migration: migration.summary || {},
        already_migrated: migration.already_migrated === true
      });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể chuyển dữ liệu khách sang tài khoản UPO.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/guest/link-email') {
    try {
      const user = await authenticatedSupabaseUser(req);
      if (rateLimited(req, 'supabase-guest-link-email', 3, 15 * 60_000, user.id)) {
        return json(res, 429, { error: 'Bạn gửi yêu cầu liên kết email quá nhanh. Hãy thử lại sau.' });
      }
      if (user.is_anonymous !== true) {
        return json(res, 409, { error: 'Phiên này không còn là tài khoản khách. Hãy đăng nhập bằng tài khoản UPO hiện có.' });
      }

      const body = await readBody(req);
      const email = cleanText(body.email, 254).toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json(res, 400, { error: 'Địa chỉ email chưa hợp lệ.' });
      }

      let redirectTo;
      try {
        const publicUrl = new URL(PUBLIC_APP_URL);
        if (publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password) throw new Error('Invalid public URL');
        redirectTo = new URL('/', publicUrl.origin).toString();
      } catch {
        return json(res, 503, { error: 'Máy chủ chưa đặt PUBLIC_APP_URL hợp lệ cho liên kết email.' });
      }

      const endpoint = new URL('/auth/v1/user', SUPABASE_URL);
      endpoint.searchParams.set('redirect_to', redirectTo);
      let response;
      try {
        response = await fetch(endpoint, {
          method: 'PUT',
          headers: {
            apikey: SUPABASE_PUBLISHABLE_KEY,
            Authorization: 'Bearer ' + bearerToken(req),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email }),
          signal: AbortSignal.timeout(12000)
        });
      } catch {
        return json(res, 502, { error: 'Không thể kết nối Supabase để liên kết email.' });
      }

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const rawMessage = String(payload.msg || payload.message || payload.error_description || '');
        if (response.status === 429) {
          return json(res, 429, { error: 'Supabase đang giới hạn gửi email xác nhận. Hãy thử lại sau.' });
        }
        if (response.status === 401 || response.status === 403) {
          return json(res, 401, { error: 'Phiên khách đã hết hạn. Hãy khôi phục phiên trước khi liên kết email.' });
        }
        if (response.status === 400 || response.status === 409 || response.status === 422) {
          const duplicate = /already|registered|exists|taken|identity/i.test(rawMessage);
          return json(res, duplicate ? 409 : 400, {
            error: duplicate
              ? 'Email này có thể đã được dùng cho tài khoản khác. UPO chưa tự gộp tài khoản; hãy giữ phiên khách hiện tại để tránh tách dữ liệu.'
              : 'Supabase chưa thể liên kết email này. Hãy kiểm tra email rồi thử lại.'
          });
        }
        console.error('[UPO Guest Account Link] Supabase HTTP', response.status);
        return json(res, 502, { error: 'Supabase chưa thể gửi email xác nhận lúc này.' });
      }

      return json(res, 200, {
        ok: true,
        needs_email_confirmation: true,
        message: 'Đã gửi email xác nhận. Hãy mở email, bấm liên kết xác nhận rồi quay lại UPO để kiểm tra.'
      });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể liên kết email cho tài khoản khách.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    if (rateLimited(req, 'supabase-login', 8, 60_000)) {
      return json(res, 429, { error: 'Bạn thử đăng nhập quá nhiều lần. Hãy chờ một phút nhé.' });
    }
    const body = await readBody(req);
    const email = cleanText(body.email, 254).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !email.includes('@') || !password || password.length > 256) {
      return json(res, 400, { error: 'Email hoặc mật khẩu chưa hợp lệ.' });
    }
    const session = await supabasePasswordLogin(email, password);
    return json(res, 200, {
      ok: true,
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
      token_type: session.token_type || 'bearer',
      user: session.user ? { id: session.user.id, email: session.user.email } : null
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
    if (rateLimited(req, 'supabase-signup', 5, 15 * 60_000)) {
      return json(res, 429, { error: 'Bạn tạo tài khoản quá nhanh. Hãy thử lại sau.' });
    }
    if (!isSupabaseConfigured()) return json(res, 503, { error: 'Supabase chưa được cấu hình.' });
    const body = await readBody(req);
    const email = cleanText(body.email, 254).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 256) {
      return json(res, 400, { error: 'Email chưa hợp lệ hoặc mật khẩu chưa đủ 8 ký tự.' });
    }
    let signupRedirect;
    try {
      const publicUrl = new URL(PUBLIC_APP_URL);
      if (publicUrl.protocol !== 'https:' || publicUrl.username || publicUrl.password) throw new Error('Invalid public URL');
      signupRedirect = new URL('/', publicUrl.origin).toString();
    } catch {
      return json(res, 503, { error: 'Máy chủ chưa đặt PUBLIC_APP_URL hợp lệ cho liên kết xác nhận tài khoản.' });
    }
    const signupEndpoint = new URL('/auth/v1/signup', SUPABASE_URL);
    signupEndpoint.searchParams.set('redirect_to', signupRedirect);
    let response;
    try {
      response = await fetch(signupEndpoint, {
        method: 'POST',
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      return json(res, 502, { error: 'Không thể kết nối Supabase để tạo tài khoản.' });
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const status = response.status === 429 ? 429 : (response.status >= 500 ? 502 : 400);
      const rawMessage = String(payload.msg || payload.message || payload.error_description || '');
      const message = /already registered|already been registered|user already exists/i.test(rawMessage)
        ? 'Email này đã có tài khoản. Hãy đăng nhập thay vì tạo tài khoản mới.'
        : (response.status === 429 ? 'Supabase đang giới hạn đăng ký. Hãy thử lại sau.' : 'Không thể tạo tài khoản. Kiểm tra email, mật khẩu và cài đặt đăng ký Supabase.');
      return json(res, status, { error: message });
    }
    return json(res, 200, {
      ok: true,
      access_token: payload.access_token || null,
      refresh_token: payload.refresh_token || null,
      expires_in: payload.expires_in || null,
      token_type: payload.token_type || 'bearer',
      user: payload.user ? { id: payload.user.id, email: payload.user.email || email } :
        (payload.id ? { id: payload.id, email: payload.email || email } : null),
      needs_email_confirmation: !payload.access_token
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/refresh') {
    if (rateLimited(req, 'supabase-refresh', 20, 60_000)) {
      return json(res, 429, { error: 'Bạn làm mới phiên quá nhanh. Hãy thử lại sau.' });
    }
    const body = await readBody(req);
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    if (!refreshToken || refreshToken.length > 4096) {
      return json(res, 400, { error: 'Refresh token không hợp lệ.' });
    }
    if (!isSupabaseConfigured()) return json(res, 503, { error: 'Supabase chưa được cấu hình.' });
    let response;
    try {
      response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      return json(res, 502, { error: 'Không thể kết nối Supabase để làm mới phiên.' });
    }
    const session = await response.json().catch(() => ({}));
    if (!response.ok) return json(res, 401, { error: 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.' });
    return json(res, 200, {
      ok: true,
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
      token_type: session.token_type || 'bearer',
      user: session.user ? { id: session.user.id, email: session.user.email, is_anonymous: session.user.is_anonymous === true } : null
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const token = bearerToken(req);
    if (!token) return json(res, 401, { error: 'Chưa có phiên đăng nhập.' });
    if (!isSupabaseConfigured()) return json(res, 503, { error: 'Supabase chưa được cấu hình.' });
    let response;
    try {
      response = await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      return json(res, 502, { error: 'Không thể kết nối Supabase để đăng xuất.' });
    }
    if (!response.ok && response.status !== 401) return json(res, 502, { error: 'Supabase chưa thể đăng xuất lúc này.' });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    try {
      const user = await authenticatedSupabaseUser(req);
      return json(res, 200, { ok: true, user: { id: user.id, email: user.email || null } });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể xác minh tài khoản.' });
    }
  }

  // Guest Cloud Save V1: snapshots are isolated by Supabase identity and app environment.
  // The table is accessed only through the server's secret key; UPO Online Player APIs are not used.
  if (req.method === 'GET' && url.pathname === '/api/player/cloud-save') {
    try {
      const user = await authenticatedSupabaseUser(req);
      if (rateLimited(req, 'player-cloud-save-read', 90, 60_000, user.id)) {
        return json(res, 429, { error: 'Đang đồng bộ Cloud Save quá nhanh. Hãy thử lại sau.' });
      }
      const rows = await supabaseRestRequest('upo_guest_cloud_saves', {
        select: 'save_data,revision,updated_at',
        user_id: 'eq.' + user.id,
        environment: 'eq.' + UPO_ENVIRONMENT,
        limit: '1'
      });
      const row = Array.isArray(rows) ? rows[0] : null;
      return json(res, 200, {
        ok: true,
        found: !!row,
        user_id: user.id,
        environment: UPO_ENVIRONMENT,
        revision: row ? Number(row.revision) || 0 : 0,
        updated_at: row ? row.updated_at : null,
        save_data: row ? row.save_data : null
      });
    } catch (error) {
      const missingTable = /upo_guest_cloud_saves|schema cache|relation .* does not exist/i.test(String(error.message || ''));
      return json(res, missingTable ? 503 : (error.status || 500), {
        error: missingTable
          ? 'Cloud Save chưa được cài đặt trong Supabase. Hãy chạy migration upo_guest_cloud_save_v1.'
          : (error.message || 'Không thể tải Cloud Save.')
      });
    }
  }

  if (req.method === 'PUT' && url.pathname === '/api/player/cloud-save') {
    try {
      const user = await authenticatedSupabaseUser(req);
      if (rateLimited(req, 'player-cloud-save-write', 30, 60_000, user.id)) {
        return json(res, 429, { error: 'Đang lưu Cloud Save quá nhanh. Hãy thử lại sau.' });
      }
      const body = await readBody(req, 3 * 1024 * 1024);
      const saveData = body && body.save_data;
      const expectedRevision = Number(body && body.expected_revision);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return json(res, 400, { error: 'Phiên bản Cloud Save không hợp lệ.' });
      }
      if (!saveData || typeof saveData !== 'object' || Array.isArray(saveData) ||
          !Array.isArray(saveData.collection) || saveData.collection.length > 20000) {
        return json(res, 400, { error: 'Dữ liệu save UPO không đúng định dạng.' });
      }
      let serialized;
      try { serialized = JSON.stringify(saveData); }
      catch { return json(res, 400, { error: 'Không thể đọc dữ liệu save UPO.' }); }
      if (Buffer.byteLength(serialized, 'utf8') > 2.5 * 1024 * 1024) {
        return json(res, 413, { error: 'Cloud Save vượt quá dung lượng cho phép (2,5 MB).' });
      }

      const identityQuery = {
        select: 'save_data,revision,updated_at',
        user_id: 'eq.' + user.id,
        environment: 'eq.' + UPO_ENVIRONMENT,
        limit: '1'
      };
      const readLatest = async () => {
        const rows = await supabaseRestRequest('upo_guest_cloud_saves', identityQuery);
        const row = Array.isArray(rows) ? rows[0] : null;
        return row ? {
          found: true,
          revision: Number(row.revision) || 0,
          updated_at: row.updated_at,
          save_data: row.save_data
        } : { found: false, revision: 0, updated_at: null, save_data: null };
      };

      if (expectedRevision === 0) {
        let created;
        try {
          created = await supabaseRestRequest('upo_guest_cloud_saves', {}, {
            method: 'POST',
            prefer: 'return=representation',
            body: {
              user_id: user.id,
              environment: UPO_ENVIRONMENT,
              save_data: saveData,
              revision: 1
            }
          });
        } catch (error) {
          if (error.status !== 409) throw error;
          const latest = await readLatest();
          return json(res, 409, {
            ok: false,
            code: 'save_conflict',
            error: 'Cloud Save đã được cập nhật ở một phiên khác.',
            cloud_save: latest
          });
        }
        const row = Array.isArray(created) ? created[0] : null;
        if (!row) {
          const latest = await readLatest();
          return json(res, 409, {
            ok: false,
            code: 'save_conflict',
            error: 'Cloud Save đã được tạo ở một phiên khác.',
            cloud_save: latest
          });
        }
        return json(res, 200, {
          ok: true, revision: Number(row.revision) || 1, updated_at: row.updated_at,
          user_id: user.id, environment: UPO_ENVIRONMENT
        });
      }

      const updated = await supabaseRestRequest('upo_guest_cloud_saves', {
        user_id: 'eq.' + user.id,
        environment: 'eq.' + UPO_ENVIRONMENT,
        revision: 'eq.' + expectedRevision
      }, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: {
          save_data: saveData,
          revision: expectedRevision + 1,
          updated_at: new Date().toISOString()
        }
      });
      const row = Array.isArray(updated) ? updated[0] : null;
      if (!row) {
        const latest = await readLatest();
        return json(res, 409, {
          ok: false,
          code: 'save_conflict',
          error: 'Có bản Cloud Save mới hơn. UPO đang giữ nguyên bản lưu trên thiết bị này để tránh ghi đè.',
          cloud_save: latest
        });
      }
      return json(res, 200, {
        ok: true, revision: Number(row.revision) || expectedRevision + 1, updated_at: row.updated_at,
        user_id: user.id, environment: UPO_ENVIRONMENT
      });
    } catch (error) {
      const missingTable = /upo_guest_cloud_saves|schema cache|relation .* does not exist/i.test(String(error.message || ''));
      return json(res, missingTable ? 503 : (error.status || 500), {
        error: missingTable
          ? 'Cloud Save chưa được cài đặt trong Supabase. Hãy chạy migration upo_guest_cloud_save_v1.'
          : (error.message || 'Không thể lưu Cloud Save.')
      });
    }
  }

  // Player Sync: all reads are scoped to the authenticated user.
  if (req.method === 'GET' && url.pathname === '/api/player/sync') {
    try {
      const user = await authenticatedSupabaseUser(req);
      const receipts = await supabaseRestRequest('player_reward_receipts', {
        select: 'id,source_type,source_id,source_label,rewards,card_data,claimed_at',
        player_id: 'eq.' + user.id,
        order: 'claimed_at.asc',
        limit: '1000'
      });
      const enrichedReceipts = await enrichCustomRewardReceipts(receipts || []);
      return json(res, 200, {
        ok: true,
        user: { id: user.id, email: user.email || null },
        receipts: enrichedReceipts,
        timezone: 'Asia/Ho_Chi_Minh'
      });
    } catch (error) {
      const missingSyncMigration = /player_reward_receipts|schema cache/i.test(String(error.message || ''));
      return json(res, missingSyncMigration ? 503 : (error.status || 500), {
        error: missingSyncMigration
          ? 'Chưa cài Player Sync V1 trong Supabase. Hãy chạy file upo_player_sync_v1.sql.'
          : (error.message || 'Không thể đồng bộ phần thưởng UPO.')
      });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/player/gifts') {
    try {
      // Public feed: visitors can view publisher gifts without creating an account.
      const token = bearerToken(req);
      const user = token ? await authenticatedSupabaseUser(req) : null;
      const now = Date.now();
      const [rows, claims] = await Promise.all([
        supabaseRestRequest('server_gifts', {
          select: 'id,title,message,rewards,starts_at,ends_at,is_published,created_at',
          is_published: 'eq.true', order: 'created_at.desc', limit: '100'
        }),
        user ? supabaseRestRequest('gift_claims', {
          select: 'gift_id', player_id: 'eq.' + user.id, limit: '1000'
        }) : Promise.resolve([])
      ]);
      const claimedIds = new Set((claims || []).map(row => row.gift_id));
      const items = (rows || []).filter(row =>
        (!row.starts_at || new Date(row.starts_at).getTime() <= now) &&
        (!row.ends_at || new Date(row.ends_at).getTime() > now)
      ).map(row => ({ ...row, claimed: claimedIds.has(row.id), can_claim: true }));
      return json(res, 200, { ok: true, guest_view: !user, items, server_time: new Date(now).toISOString() });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể tải Gift Center từ server.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/player/gifts/claim') {
    try {
      if (rateLimited(req, 'player-gift-claim', 30, 60_000)) {
        return json(res, 429, { error: 'Bạn thao tác nhận quà quá nhanh. Hãy thử lại sau.' });
      }
      await authenticatedSupabaseUser(req);
      const body = await readBody(req);
      const giftId = String(body.gift_id || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(giftId)) {
        return json(res, 400, { error: 'Mã quà không hợp lệ.' });
      }
      const claim = await supabasePlayerRpc(req, 'claim_server_gift_v3', { p_gift_id: giftId });
      if (!claim || claim.ok !== true) {
        const code = claim && claim.error || 'gift_unavailable';
        const message = code === 'already_claimed' ? 'Bạn đã nhận gói quà này rồi.' :
          code === 'gift_unavailable' ? 'Quà chưa mở, đã hết hạn hoặc không còn khả dụng.' :
          'Không thể nhận gói quà này.';
        return json(res, 409, { ok: false, code, error: message });
      }
      return json(res, 200, { ok: true, claim });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể nhận quà server.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/player/redeem') {
    try {
      if (rateLimited(req, 'player-redeem', 20, 60_000)) {
        return json(res, 429, { error: 'Bạn nhập mã quá nhanh. Hãy thử lại sau.' });
      }
      await authenticatedSupabaseUser(req);
      const body = await readBody(req);
      const code = cleanText(body.code, 32).toUpperCase();
      if (!/^[A-Z0-9_-]{4,32}$/.test(code)) {
        return json(res, 400, { error: 'Mã Redeem phải có 4–32 ký tự A–Z, 0–9, gạch ngang hoặc gạch dưới.' });
      }
      const claim = await supabasePlayerRpc(req, 'claim_redeem_code_v3', { p_code: code });
      if (!claim || claim.ok !== true) {
        const codeError = claim && claim.error || 'code_unavailable';
        const messages = {
          invalid_code: 'Cấu trúc mã không hợp lệ.',
          code_unavailable: 'Mã không tồn tại, chưa kích hoạt hoặc đã hết hạn.',
          code_exhausted: 'Mã đã hết lượt sử dụng.',
          already_redeemed: 'Tài khoản này đã sử dụng mã đó rồi.'
        };
        return json(res, 409, { ok: false, code: codeError, error: messages[codeError] || 'Không thể đổi mã này.' });
      }
      return json(res, 200, { ok: true, claim });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể đổi Redeem Code.' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/custom-cards') {
    try {
      const rows = await supabaseRestRequest('upo_custom_cards', {
        select: 'id,environment,card_id,name,emoji,rarity,power,pack_key,description,include_in_catalog,include_in_pack,pack_keys,pack_rules,drop_weight,is_published,revision,update_existing_version,playstyle_mode,playstyle_key,created_at,updated_at',
        environment: 'eq.' + UPO_ENVIRONMENT,
        order: 'created_at.asc', limit: '1000'
      });
      const all = (rows || []).map(presentCustomCard);
      const publicItems = all.filter(card => card.is_active && card.catalog_published);
      const packCards = all.filter(card => card.is_active && card.pack_rules.length > 0);
      const ownedUpdates = all.filter(card => card.update_existing_version > 1);
      return json(res, 200, {
        ok: true, items: publicItems, pack_cards: packCards,
        owned_updates: ownedUpdates, environment: UPO_ENVIRONMENT,
        server_time: new Date().toISOString()
      });
    } catch (error) {
      if (/upo_custom_cards|schema cache|relation .* does not exist/i.test(String(error.message || ''))) {
        return json(res, 200, { ok: true, items: [], pack_cards: [], owned_updates: [], setup_required: true });
      }
      return json(res, error.status || 500, { error: error.message || 'Không thể tải danh mục thẻ tùy chỉnh.' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/me') {
    try {
      const user = await authenticatedSupabaseUser(req);
      const role = await supabaseAdminRole(user.id);
      return json(res, 200, {
        ok: true,
        authenticated: true,
        isAdmin: !!role,
        role,
        user: { id: user.id, email: user.email || null }
      });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể xác minh quyền Admin.' });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/cards') {
    return adminJson(req, res, async () => {
      if (!ADMIN_CARD_CATALOG.size) return json(res, 503, { error: 'Không tải được danh mục thẻ UPO. Kiểm tra file upo11_card_database.json.' });
      const baseCards = [...ADMIN_CARD_CATALOG.values()].map(card => ({
        card_id: card.card_id,
        pack_key: card.pack_key,
        pack_name: card.pack_name,
        name: card.name,
        emoji: card.emoji,
        rarity: card.rarity,
        is_custom_card: false
      }));
      let customRows = [];
      try {
        customRows = await supabaseRestRequest('upo_custom_cards', {
          select: 'card_id,name,emoji,rarity,power,pack_key,description,revision,playstyle_mode,playstyle_key',
          environment: 'eq.' + UPO_ENVIRONMENT,
          is_published: 'eq.true',
          order: 'created_at.asc',
          limit: '1000'
        });
      } catch (error) {
        if (!/upo_custom_cards|schema cache|relation .* does not exist/i.test(String(error.message || ''))) throw error;
      }
      const customCards = (customRows || [])
        .filter(card => /^CUS-[0-9]{3}$/.test(String(card.card_id || '')) &&
          CUSTOM_CARD_PACK_NAMES[card.pack_key] && CUSTOM_CARD_RARITIES.includes(card.rarity))
        .map(card => ({
          card_id: card.card_id,
          pack_key: card.pack_key,
          pack_name: CUSTOM_CARD_PACK_NAMES[card.pack_key],
          name: card.name,
          emoji: card.emoji,
          rarity: card.rarity,
          description: card.description || '',
          power: Number(card.power),
          custom_card_version: Math.max(1, Number(card.revision) || 1),
          is_custom_card: true
        }));
      const cards = [...baseCards, ...customCards];
      return json(res, 200, {
        ok: true, total: cards.length,
        base_total: baseCards.length, custom_total: customCards.length,
        items: cards
      });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/custom-cards') {
    return adminJson(req, res, async () => {
      try {
        const rows = await supabaseRestRequest('upo_custom_cards', {
          select: 'id,environment,card_id,name,emoji,rarity,power,pack_key,description,include_in_catalog,include_in_pack,pack_keys,pack_rules,drop_weight,is_published,revision,update_existing_version,playstyle_mode,playstyle_key,created_at,updated_at',
          environment: 'eq.' + UPO_ENVIRONMENT,
          order: 'created_at.desc', limit: '1000'
        });
        return json(res, 200, { ok: true, environment: UPO_ENVIRONMENT, items: (rows || []).map(presentCustomCard) });
      } catch (error) {
        if (/upo_custom_cards|schema cache|relation .* does not exist/i.test(String(error.message || ''))) {
          return json(res, 503, { error: 'Chưa cài phần mở rộng Card Creator V1 trong Supabase. Hãy chạy file upo_card_creator_v1.sql.' });
        }
        throw error;
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/custom-cards') {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const card = normalizeCustomCardInput(body);
      await validateCustomCardProbabilities(card.rarity, card.pack_rules);
      const cardId = await nextCustomCardId();
      const insert = customCardDbPayload(card, {
        environment: UPO_ENVIRONMENT,
        card_id: cardId,
        revision: 1,
        update_existing_version: 1,
        is_published: true,
        created_by: user.id,
        updated_by: user.id
      });
      const rows = await supabaseRestRequest('upo_custom_cards', {}, {
        method: 'POST', prefer: 'return=representation', body: insert
      });
      const rawItem = Array.isArray(rows) ? rows[0] : rows;
      const item = presentCustomCard(rawItem);
      await adminAudit(user.id, 'custom_card.create', 'custom_card', rawItem && rawItem.id, {
        card_id: cardId, name: card.name, rarity: card.rarity, power: card.power,
        catalog_published: card.catalog_published, pack_rules: card.pack_rules,
        environment: UPO_ENVIRONMENT
      });
      return json(res, 201, { ok: true, item });
    });
  }

  const customCardItemMatch = url.pathname.match(/^\/api\/admin\/custom-cards\/([0-9a-f-]{36})$/i);
  if (req.method === 'PATCH' && customCardItemMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const existing = await getCustomCardById(customCardItemMatch[1]);
      if (!existing) return json(res, 404, { error: 'Không tìm thấy thẻ tùy chỉnh trong môi trường này.' });
      const card = normalizeCustomCardInput(body);
      if (existing.is_published === true) await validateCustomCardProbabilities(card.rarity, card.pack_rules, existing.id);
      const nextVersion = Math.max(1, Number(existing.revision) || 1) + 1;
      const applyToOwned = body.apply_to_owned === true;
      const update = customCardDbPayload(card, {
        revision: nextVersion,
        update_existing_version: applyToOwned ? nextVersion : Math.max(1, Number(existing.update_existing_version) || 1),
        updated_by: user.id,
        updated_at: new Date().toISOString()
      });
      const rows = await supabaseRestRequest('upo_custom_cards', {
        id: 'eq.' + existing.id, environment: 'eq.' + UPO_ENVIRONMENT
      }, {
        method: 'PATCH', prefer: 'return=representation', body: update
      });
      const rawItem = Array.isArray(rows) ? rows[0] : rows;
      if (!rawItem) return json(res, 404, { error: 'Thẻ tùy chỉnh không còn tồn tại.' });
      const item = presentCustomCard(rawItem);
      let ownershipUpdate = { online_inventory_updated: 0, reward_receipts_updated: 0 };
      if (applyToOwned) {
        const result = await supabaseRestRequest('rpc/upo_admin_update_custom_card_owned_v2', {}, {
          method: 'POST',
          body: {
            p_card_id: item.card_id, p_name: item.name, p_emoji: item.emoji,
            p_rarity: item.rarity, p_power: item.power, p_pack_key: item.pack_key,
            p_pack_name: CUSTOM_CARD_PACK_NAMES[item.pack_key],
            p_description: item.description, p_version: item.version,
          p_playstyle_mode: item.playstyle_mode, p_playstyle_key: item.playstyle_key
          }
        });
        ownershipUpdate = {
          online_inventory_updated: Number(result && result.online_inventory_updated) || 0,
          reward_receipts_updated: Number(result && result.reward_receipts_updated) || 0
        };
      }
      await adminAudit(user.id, 'custom_card.update', 'custom_card', item.id, {
        card_id: item.card_id, version: item.version, apply_to_owned: applyToOwned,
        ownership_update: ownershipUpdate, environment: UPO_ENVIRONMENT
      });
      return json(res, 200, { ok: true, item, apply_to_owned: applyToOwned, ownership_update: ownershipUpdate });
    });
  }

  const customCardStatusMatch = url.pathname.match(/^\/api\/admin\/custom-cards\/([0-9a-f-]{36})\/status$/i);
  if (req.method === 'PATCH' && customCardStatusMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const active = body.active === true;
      const rows = await supabaseRestRequest('upo_custom_cards', {
        id: 'eq.' + customCardStatusMatch[1], environment: 'eq.' + UPO_ENVIRONMENT
      }, {
        method: 'PATCH', prefer: 'return=representation',
        body: { is_published: active, updated_by: user.id, updated_at: new Date().toISOString() }
      });
      const rawItem = Array.isArray(rows) ? rows[0] : rows;
      if (!rawItem) return json(res, 404, { error: 'Không tìm thấy thẻ tùy chỉnh trong môi trường này.' });
      const item = presentCustomCard(rawItem);
      await adminAudit(user.id, active ? 'custom_card.activate' : 'custom_card.pause', 'custom_card', item.id, {
        card_id: item.card_id, name: item.name, environment: UPO_ENVIRONMENT
      });
      return json(res, 200, { ok: true, item });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/custom-cards/players') {
    return adminJson(req, res, async () => {
      const rawQuery = cleanText(url.searchParams.get('q') || '', 80).replace(/[%,*(),]/g, '').trim();
      const query = { select: 'id,display_name', order: 'created_at.desc', limit: '30' };
      if (rawQuery) {
        if (/^[0-9a-f-]{36}$/i.test(rawQuery)) query.id = 'eq.' + rawQuery;
        else query.display_name = 'ilike.*' + rawQuery + '*';
      }
      const rows = await supabaseRestRequest('players', query);
      return json(res, 200, { ok: true, items: rows || [] });
    });
  }

  const customCardGrantMatch = url.pathname.match(/^\/api\/admin\/custom-cards\/([0-9a-f-]{36})\/grant$/i);
  if (req.method === 'POST' && customCardGrantMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const userId = String(body.user_id || '').trim();
      const quantity = Number(body.quantity || 1);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
        return json(res, 400, { error: 'Hãy chọn một Player hợp lệ trước khi trao thẻ.' });
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
        return json(res, 400, { error: 'Số lượng trao phải từ 1 đến 10 thẻ.' });
      }
      const players = await supabaseRestRequest('players', {
        select: 'id,display_name', id: 'eq.' + userId, limit: '1'
      });
      const player = (players || [])[0];
      if (!player) return json(res, 404, { error: 'Không tìm thấy người chơi trong danh bạ UPO.' });
      const result = await supabaseRestRequest('rpc/upo_admin_grant_custom_card_v1', {}, {
        method: 'POST',
        body: {
          p_user_id: userId, p_custom_card_id: customCardGrantMatch[1],
          p_environment: UPO_ENVIRONMENT, p_quantity: quantity
        }
      });
      if (!result || result.ok !== true) return json(res, 400, { error: 'Máy chủ không thể trao thẻ tùy chỉnh.' });
      await adminAudit(user.id, 'custom_card.grant', 'player', userId, {
        card_record_id: customCardGrantMatch[1], card_id: result.card_id,
        player_name: player.display_name, quantity, environment: UPO_ENVIRONMENT
      });
      return json(res, 200, {
        ok: true, granted: Number(result.granted) || quantity,
        player: { id: player.id, display_name: player.display_name },
        card_id: result.card_id
      });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/gifts') {
    return adminJson(req, res, async () => {
      const items = await supabaseRestRequest('server_gifts', { select: 'id,title,message,rewards,starts_at,ends_at,is_published,created_at', order: 'created_at.desc', limit: '50' });
      return json(res, 200, { ok: true, items: items || [] });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/gifts') {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const title = cleanText(body.title, 100);
      const message = cleanText(body.message, 500);
      if (!title) return json(res, 400, { error: 'Tên gói quà không được để trống.' });
      const rewards = await adminGiftCodeRewards(body.rewards, body.card_id || '');
      const startsAt = adminDate(body.starts_at, new Date().toISOString(), 'bắt đầu');
      const endsAt = adminDate(body.ends_at, null, 'kết thúc');
      if (endsAt && new Date(endsAt) <= new Date(startsAt)) return json(res, 400, { error: 'Ngày kết thúc phải sau ngày bắt đầu.' });
      const rows = await supabaseRestRequest('server_gifts', {}, { method: 'POST', prefer: 'return=representation',
        body: { title, message, rewards, starts_at: startsAt, ends_at: endsAt, is_published: body.publish === true, created_by: user.id } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      await adminAudit(user.id, 'gift.create', 'server_gift', item && item.id, { title, rewards, published: body.publish === true });
      return json(res, 201, { ok: true, item });
    });
  }

  const adminGiftPublishMatch = url.pathname.match(new RegExp('^/api/admin/gifts/([0-9a-f-]{36})/publish$', 'i'));
  if (req.method === 'PATCH' && adminGiftPublishMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const rows = await supabaseRestRequest('server_gifts', { id: 'eq.' + adminGiftPublishMatch[1] }, { method: 'PATCH', prefer: 'return=representation', body: { is_published: body.active === true } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy gói quà.' });
      await adminAudit(user.id, body.active === true ? 'gift.publish' : 'gift.unpublish', 'server_gift', item.id, { title: item.title });
      return json(res, 200, { ok: true, item });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/codes') {
    return adminJson(req, res, async () => {
      const items = await supabaseRestRequest('redeem_codes', { select: 'id,code,rewards,max_uses,uses_count,starts_at,expires_at,is_active,created_at', order: 'created_at.desc', limit: '100' });
      return json(res, 200, { ok: true, items: items || [] });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/codes') {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const code = cleanText(body.code || ('UPO-' + crypto.randomBytes(5).toString('hex')), 32).toUpperCase();
      if (!/^[A-Z0-9_-]{4,32}$/.test(code)) return json(res, 400, { error: 'Mã chỉ gồm 4–32 ký tự A–Z, 0–9, gạch ngang hoặc gạch dưới.' });
      const rewards = await adminGiftCodeRewards(body.rewards, body.card_id || '');
      let maxUses = null;
      if (body.max_uses !== null && body.max_uses !== undefined && body.max_uses !== '') {
        maxUses = Number(body.max_uses);
        if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000000) return json(res, 400, { error: 'Tổng lượt dùng phải từ 1 đến 1.000.000 hoặc để trống.' });
      }
      const startsAt = adminDate(body.starts_at, new Date().toISOString(), 'bắt đầu');
      const expiresAt = adminDate(body.expires_at, null, 'hết hạn');
      if (expiresAt && new Date(expiresAt) <= new Date(startsAt)) return json(res, 400, { error: 'Ngày hết hạn phải sau ngày bắt đầu.' });
      const rows = await supabaseRestRequest('redeem_codes', {}, { method: 'POST', prefer: 'return=representation',
        body: { code, rewards, max_uses: maxUses, starts_at: startsAt, expires_at: expiresAt, is_active: body.activate === true, created_by: user.id } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      await adminAudit(user.id, 'code.create', 'redeem_code', item && item.id, { code, rewards, max_uses: maxUses, active: body.activate === true });
      return json(res, 201, { ok: true, item });
    });
  }

  const adminCodeStatusMatch = url.pathname.match(new RegExp('^/api/admin/codes/([0-9a-f-]{36})/status$', 'i'));
  if (req.method === 'PATCH' && adminCodeStatusMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const rows = await supabaseRestRequest('redeem_codes', { id: 'eq.' + adminCodeStatusMatch[1] }, { method: 'PATCH', prefer: 'return=representation', body: { is_active: body.active === true } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy Redeem Code.' });
      await adminAudit(user.id, body.active === true ? 'code.activate' : 'code.deactivate', 'redeem_code', item.id, { code: item.code });
      return json(res, 200, { ok: true, item });
    });
  }

  // Public, read-only game economy configuration. Only non-secret tuning values are exposed;
  // the service key stays on the server. The Admin row remains the single source of truth.
  if (req.method === 'GET' && url.pathname === '/api/game/economy') {
    try {
      const economy = await loadEconomySettings();
      res.setHeader('Cache-Control', 'no-store');
      return json(res, 200, {
        ok: true,
        economy: {
          environment: economy.environment,
          revision: economy.revision,
          pack_prices: economy.pack_prices,
          premium_multiplier: economy.premium_multiplier,
          premium_discount_5: economy.premium_discount_5,
          premium_discount_10: economy.premium_discount_10,
          standard_weights: economy.standard_weights,
          premium_weights: economy.premium_weights,
          updated_at: economy.updated_at
        }
      });
    } catch (error) {
      return json(res, error.status || 503, {
        error: error.message || 'Chưa thể tải cấu hình kinh tế từ máy chủ.'
      });
    }
  }

  // Public announcement feed: visibility is calculated from server time, independent of Admin being open.
  if (req.method === 'GET' && url.pathname === '/api/announcements') {
    const now = Date.now();
    const serverTime = new Date(now).toISOString();
    let rows = [];
    try {
      rows = await supabaseRestRequest('server_announcements', { select: 'id,title,body,starts_at,ends_at,is_published', order: 'starts_at.asc', limit: '100' });
    } catch (error) {
      // Announcements are optional: a missing Admin migration must not crash the whole game server.
      console.error('[UPO Announcements] Feed unavailable:', error && error.message ? error.message : error);
      return json(res, 200, {
        ok: true,
        server_time: serverTime,
        timezone: 'Asia/Ho_Chi_Minh',
        items: [],
        degraded: true
      });
    }
    const items = (rows || []).filter(item => item.is_published === true &&
      (!item.starts_at || new Date(item.starts_at).getTime() <= now) &&
      (!item.ends_at || new Date(item.ends_at).getTime() > now));
    return json(res, 200, { ok: true, server_time: serverTime, timezone: 'Asia/Ho_Chi_Minh', items });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/announcements') {
    return adminJson(req, res, async () => {
      const items = await supabaseRestRequest('server_announcements', { select: 'id,title,body,starts_at,ends_at,is_published,created_at', order: 'created_at.desc', limit: '50' });
      return json(res, 200, { ok: true, items: items || [] });
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/announcements') {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const title = cleanText(body.title, 100);
      const message = cleanText(body.body, 2000);
      if (!title || !message) return json(res, 400, { error: 'Tiêu đề và nội dung không được để trống.' });
      const startsAt = adminDate(body.starts_at, new Date().toISOString(), 'bắt đầu');
      const endsAt = adminDate(body.ends_at, null, 'kết thúc');
      if (endsAt && new Date(endsAt) <= new Date(startsAt)) return json(res, 400, { error: 'Ngày kết thúc phải sau ngày bắt đầu.' });
      const rows = await supabaseRestRequest('server_announcements', {}, { method: 'POST', prefer: 'return=representation',
        body: { title, body: message, starts_at: startsAt, ends_at: endsAt, is_published: body.publish === true, created_by: user.id } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      await adminAudit(user.id, 'announcement.create', 'announcement', item && item.id, { title, published: body.publish === true });
      return json(res, 201, { ok: true, item });
    });
  }

  const adminAnnouncementItemMatch = url.pathname.match(new RegExp('^/api/admin/announcements/([0-9a-f-]{36})$', 'i'));
  if (req.method === 'PATCH' && adminAnnouncementItemMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const title = cleanText(body.title, 100);
      const message = cleanText(body.body, 2000);
      if (!title || !message) return json(res, 400, { error: 'Tiêu đề và nội dung không được để trống.' });
      const startsAt = adminDate(body.starts_at, new Date().toISOString(), 'bắt đầu');
      const endsAt = adminDate(body.ends_at, null, 'kết thúc');
      if (endsAt && new Date(endsAt) <= new Date(startsAt)) return json(res, 400, { error: 'Ngày kết thúc phải sau ngày bắt đầu.' });
      const rows = await supabaseRestRequest('server_announcements', { id: 'eq.' + adminAnnouncementItemMatch[1] }, {
        method: 'PATCH', prefer: 'return=representation',
        body: { title, body: message, starts_at: startsAt, ends_at: endsAt, is_published: body.publish === true }
      });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy thông báo.' });
      await adminAudit(user.id, 'announcement.update', 'announcement', item.id, { title, published: body.publish === true, starts_at: startsAt, ends_at: endsAt });
      return json(res, 200, { ok: true, item });
    });
  }

  if (req.method === 'DELETE' && adminAnnouncementItemMatch) {
    return adminJson(req, res, async (user) => {
      const rows = await supabaseRestRequest('server_announcements', { id: 'eq.' + adminAnnouncementItemMatch[1] }, {
        method: 'DELETE', prefer: 'return=representation'
      });
      const item = Array.isArray(rows) ? rows[0] : null;
      if (!item) return json(res, 404, { error: 'Không tìm thấy thông báo.' });
      await adminAudit(user.id, 'announcement.delete', 'announcement', item.id, { title: item.title });
      return json(res, 200, { ok: true, deleted: item.id });
    });
  }

  const adminAnnouncementPublishMatch = url.pathname.match(new RegExp('^/api/admin/announcements/([0-9a-f-]{36})/publish$', 'i'));
  if (req.method === 'PATCH' && adminAnnouncementPublishMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const rows = await supabaseRestRequest('server_announcements', { id: 'eq.' + adminAnnouncementPublishMatch[1] }, { method: 'PATCH', prefer: 'return=representation', body: { is_published: body.active === true } });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy thông báo.' });
      await adminAudit(user.id, body.active === true ? 'announcement.publish' : 'announcement.unpublish', 'announcement', item.id, { title: item.title });
      return json(res, 200, { ok: true, item });
    });
  }


  if (req.method === 'GET' && url.pathname === '/api/admin/events') {
    return adminJson(req, res, async () => {
      const items = await supabaseRestRequest('upo_server_events', {
        select: 'id,environment,title,body,event_type,theme_key,banner_emoji,rewards,season_id,starts_at,ends_at,is_published,created_at,updated_at',
        environment: 'eq.' + UPO_ENVIRONMENT, order: 'starts_at.desc', limit: '100'
      });
      return json(res, 200, { ok: true, environment: UPO_ENVIRONMENT, items: items || [] });
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/events') {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const seasonId = await adminOperations.validateSeasonId(body.season_id || null);
      const title = cleanText(body.title, 100);
      const message = cleanText(body.body, 2000);
      const startsAt = adminDate(body.starts_at, null, 'bắt đầu');
      const endsAt = adminDate(body.ends_at, null, 'kết thúc');
      if (!title || !startsAt || !endsAt || new Date(endsAt) <= new Date(startsAt)) {
        return json(res, 400, { error: 'Sự kiện cần có tên, giờ bắt đầu và giờ kết thúc hợp lệ.' });
      }
      const rewards = adminRewards(body.rewards, body.card_id || '', true);
      const eventType = cleanText(body.event_type, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
      const themeKey = cleanText(body.theme_key, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
      const rows = await supabaseRestRequest('upo_server_events', {}, {
        method: 'POST', prefer: 'return=representation',
        body: {
          environment: UPO_ENVIRONMENT, title, body: message, event_type: eventType,
          theme_key: themeKey, banner_emoji: cleanText(body.banner_emoji, 12, '🎉'),
          rewards, season_id: seasonId, starts_at: startsAt, ends_at: endsAt, is_published: body.publish === true, created_by: user.id
        }
      });
      const item = Array.isArray(rows) ? rows[0] : rows;
      await adminAudit(user.id, 'event.create', 'server_event', item && item.id, {
        title, environment: UPO_ENVIRONMENT, starts_at: startsAt, ends_at: endsAt,
        published: body.publish === true, rewards
      });
      return json(res, 201, { ok: true, item });
    });
  }
  const adminEventItemMatch = url.pathname.match(new RegExp('^/api/admin/events/([0-9a-f-]{36})$', 'i'));
  if (req.method === 'PATCH' && adminEventItemMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const seasonId = await adminOperations.validateSeasonId(body.season_id || null);
      const title = cleanText(body.title, 100), message = cleanText(body.body, 2000);
      const startsAt = adminDate(body.starts_at, null, 'bắt đầu'), endsAt = adminDate(body.ends_at, null, 'kết thúc');
      if (!title || !startsAt || !endsAt || new Date(endsAt) <= new Date(startsAt)) {
        return json(res, 400, { error: 'Sự kiện cần có tên, giờ bắt đầu và giờ kết thúc hợp lệ.' });
      }
      const rewards = adminRewards(body.rewards, body.card_id || '', true);
      const eventType = cleanText(body.event_type, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
      const themeKey = cleanText(body.theme_key, 40, 'general').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'general';
      const rows = await supabaseRestRequest('upo_server_events', {
        id: 'eq.' + adminEventItemMatch[1], environment: 'eq.' + UPO_ENVIRONMENT
      }, {
        method: 'PATCH', prefer: 'return=representation',
        body: {
          title, body: message, event_type: eventType, theme_key: themeKey,
          banner_emoji: cleanText(body.banner_emoji, 12, '🎉'), rewards,
          season_id: seasonId, starts_at: startsAt, ends_at: endsAt, updated_at: new Date().toISOString()
        }
      });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy sự kiện trong môi trường này.' });
      await adminAudit(user.id, 'event.update', 'server_event', item.id, { title, starts_at: startsAt, ends_at: endsAt, rewards });
      return json(res, 200, { ok: true, item });
    });
  }
  const adminEventPublishMatch = url.pathname.match(new RegExp('^/api/admin/events/([0-9a-f-]{36})/publish$', 'i'));
  if (req.method === 'PATCH' && adminEventPublishMatch) {
    return adminJson(req, res, async (user) => {
      const body = await readBody(req);
      const rows = await supabaseRestRequest('upo_server_events', {
        id: 'eq.' + adminEventPublishMatch[1], environment: 'eq.' + UPO_ENVIRONMENT
      }, {
        method: 'PATCH', prefer: 'return=representation',
        body: { is_published: body.active === true, updated_at: new Date().toISOString() }
      });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 404, { error: 'Không tìm thấy sự kiện.' });
      await adminAudit(user.id, body.active === true ? 'event.publish' : 'event.pause', 'server_event', item.id, { title: item.title });
      return json(res, 200, { ok: true, item });
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/economy') {
    return adminJson(req, res, async () => json(res, 200, { ok: true, economy: await loadEconomySettings() }));
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/economy') {
    return adminJson(req, res, async (user) => {
      const validated = validateEconomySettings(await readBody(req));
      const current = await loadEconomySettings();
      const rows = await supabaseRestRequest('upo_economy_settings', {
        environment: 'eq.' + UPO_ENVIRONMENT, revision: 'eq.' + current.revision
      }, {
        method: 'PATCH', prefer: 'return=representation',
        body: { ...validated, revision: current.revision + 1, updated_by: user.id, updated_at: new Date().toISOString() }
      });
      const item = Array.isArray(rows) ? rows[0] : rows;
      if (!item) return json(res, 409, { error: 'Cấu hình kinh tế vừa được Admin khác chỉnh sửa. Hãy tải lại rồi thử lại.' });
      await adminAudit(user.id, 'economy.update', 'economy_settings', UPO_ENVIRONMENT, {
        environment: UPO_ENVIRONMENT, revision: item.revision,
        pack_prices: item.pack_prices, premium_multiplier: item.premium_multiplier,
        premium_discount_5: item.premium_discount_5, premium_discount_10: item.premium_discount_10
      });
      return json(res, 200, { ok: true, economy: item });
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/history') {
    return adminJson(req, res, async () => {
      const items = await supabaseRestRequest('admin_audit_logs', { select: 'id,admin_id,action,target_type,target_id,details,created_at', order: 'created_at.desc', limit: '100' });
      return json(res, 200, { ok: true, items: items || [] });
    });
  }


  // UPO Server Events V1. Player identity is verified before server-only claims.
  if (req.method === 'GET' && url.pathname === '/api/player/events') {
    try {
      // Public event feed. Claims are queried only for an authenticated or guest session.
      const token = bearerToken(req);
      const user = token ? await authenticatedSupabaseUser(req) : null;
      const [rows, claims, seasons] = await Promise.all([
        supabaseRestRequest('upo_server_events', {
          select: 'id,title,body,event_type,theme_key,banner_emoji,rewards,season_id,starts_at,ends_at,is_published,created_at',
          environment: 'eq.' + UPO_ENVIRONMENT, is_published: 'eq.true',
          order: 'starts_at.desc', limit: '100'
        }),
        user ? supabaseRestRequest('upo_server_event_claims', {
          select: 'event_id', player_id: 'eq.' + user.id, limit: '1000'
        }) : Promise.resolve([]),
        supabaseRestRequest('upo_server_seasons', {
          select: 'id,title,theme_key,starts_at,ends_at',
          environment: 'eq.' + UPO_ENVIRONMENT, is_published: 'eq.true', limit: '100'
        })
      ]);
      const seasonMap = new Map((seasons || []).map(season => [season.id, season]));
      const claimed = new Set((claims || []).map(row => row.event_id));
      const items = (rows || []).map(row => {
        const rewards = row.rewards && typeof row.rewards === 'object' ? row.rewards : {};
        const canClaim = Number(rewards.coins || 0) > 0 || Number(rewards.diamonds || 0) > 0 ||
          Number(rewards.premium_tickets || 0) > 0 || !!rewards.card;
        return { ...row, season: row.season_id ? seasonMap.get(row.season_id) || null : null, claimed: claimed.has(row.id), can_claim: canClaim };
      });
      return json(res, 200, {
        ok: true, environment: UPO_ENVIRONMENT, guest_view: !user,
        server_time: new Date().toISOString(), items
      });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể tải sự kiện UPO.' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/player/events/claim') {
    try {
      const user = await authenticatedSupabaseUser(req);
      if (rateLimited(req, 'player-event-claim', 20, 60_000, user.id)) {
        return json(res, 429, { error: 'Bạn nhận thưởng sự kiện quá nhanh. Hãy thử lại sau.' });
      }
      const body = await readBody(req);
      const eventId = String(body.event_id || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventId)) {
        return json(res, 400, { error: 'Mã sự kiện không hợp lệ.' });
      }
      const claim = await supabaseRestRequest('rpc/claim_server_event_v1', {}, {
        method: 'POST', body: { p_user_id: user.id, p_event_id: eventId, p_environment: UPO_ENVIRONMENT }
      });
      if (!claim || claim.ok !== true) {
        const code = claim && claim.error || 'event_unavailable';
        const messages = {
          already_claimed: 'Tài khoản này đã nhận thưởng sự kiện rồi.',
          event_unavailable: 'Sự kiện chưa mở, đã kết thúc hoặc không còn khả dụng.'
        };
        return json(res, 409, { ok: false, code, error: messages[code] || 'Không thể nhận thưởng sự kiện.' });
      }
      try { await adminOperations.recordActivity(user.id, 'event_claim', 'event-claim:' + eventId); }
      catch (missionError) { console.warn('[UPO Missions] Event claim progress not recorded:', missionError.message); }
      return json(res, 200, { ok: true, claim });
    } catch (error) {
      return json(res, error.status || 500, { error: error.message || 'Không thể nhận thưởng sự kiện.' });
    }
  }

  // UPO Online Directory V1. Isolated from Admin and existing gameplay APIs.
  if (url.pathname.startsWith('/api/online/')) {
    try {
      const user = await authenticatedSupabaseUser(req);

      // Server-authoritative pack opening. The client sends only a pack choice and idempotency key;
      // card selection, rarity, variant, POWER, price, pity and wallet changes are server controlled.
      if (req.method === 'GET' && url.pathname === '/api/online/pack-state') {
        if (!ONLINE_PACK_ENGINE) {
          return json(res, 503, { error: 'Catalog mở pack Online chưa sẵn sàng trên máy chủ.' });
        }
        try {
          const [states, wallets] = await Promise.all([
            supabaseRestRequest('upo_online_pack_state', {
              select: 'pity_legendary,pity_mythic,updated_at',
              user_id: 'eq.' + user.id,
              limit: '1'
            }),
            supabaseRestRequest('wallets', {
              select: 'coins,diamonds,premium_tickets,updated_at',
              player_id: 'eq.' + user.id,
              limit: '1'
            })
          ]);
          const state = (states || [])[0] || { pity_legendary: 0, pity_mythic: 0 };
          const wallet = (wallets || [])[0] || null;
          return json(res, 200, {
            ok: true,
            pity: {
              legendary: Math.max(0, Math.min(19, Number(state.pity_legendary) || 0)),
              mythic: Math.max(0, Math.min(99, Number(state.pity_mythic) || 0)),
              updated_at: state.updated_at || null
            },
            wallet: wallet ? {
              coins: Math.max(0, Number(wallet.coins) || 0),
              diamonds: Math.max(0, Number(wallet.diamonds) || 0),
              premium_tickets: Math.max(0, Number(wallet.premium_tickets) || 0),
              updated_at: wallet.updated_at || null
            } : { coins: 0, diamonds: 0, premium_tickets: 0, updated_at: null },
            packs: ONLINE_PACK_ENGINE.packs,
            economy: await loadEconomySettings(),
            cards_per_pack: 10,
            mode: 'server_authoritative'
          });
        } catch (error) {
          if (/upo_online_pack_state|schema cache|relation .* does not exist/i.test(String(error.message || ''))) {
            return json(res, 503, { error: 'Chưa cài upo_online_pack_opening_v1.sql sau migration kho Online. Ví local vẫn được giữ nguyên.' });
          }
          throw error;
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/online/open-packs') {
        if (rateLimited(req, 'online-pack-opening', 12, 60_000, user.id)) {
          return json(res, 429, { error: 'Bạn mở pack Online quá nhanh. Hãy thử lại sau.' });
        }
        if (!ONLINE_PACK_ENGINE) {
          return json(res, 503, { error: 'Catalog mở pack Online chưa sẵn sàng trên máy chủ.' });
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: 'Dữ liệu mở pack Online không hợp lệ.' });
        }
        const packKey = String(body.pack_key || '');
        const premium = body.premium === true;
        const packCount = Number(body.pack_count);
        const usePremiumTicket = body.use_premium_ticket === true;
        const idempotencyKey = String(body.idempotency_key || '').trim();
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidPattern.test(idempotencyKey)) {
          return json(res, 400, { error: 'Thiếu mã giao dịch mở pack hợp lệ. Hãy gửi idempotency_key dạng UUID.' });
        }
        if (!['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow'].includes(packKey) ||
            !Number.isInteger(packCount) || ![1,5,10].includes(packCount)) {
          return json(res, 400, { error: 'Chỉ hỗ trợ 7 pack hiện có và số lượng ×1, ×5 hoặc ×10.' });
        }
        if (packKey === 'rainbow' && (premium || packCount !== 1 || usePremiumTicket)) {
          return json(res, 400, { error: 'Rainbow là gói cố định Standard ×1; không hỗ trợ Premium, vé hoặc gói nhiều lượt.' });
        }
        if (usePremiumTicket && (!premium || packCount !== 1)) {
          return json(res, 400, { error: 'Vé Premium chỉ dùng cho một Premium Pack ×1.' });
        }

        const messages = {
          insufficient_coins: 'Ví Online không đủ Coins để mở pack này.',
          insufficient_premium_tickets: 'Ví Online không có đủ Premium Ticket.',
          economy_settings_unavailable: 'Cấu hình nền kinh tế máy chủ chưa sẵn sàng.',
          economy_settings_changed: 'Giá hoặc tỷ lệ vừa được Admin cập nhật. Hệ thống đang tính lại lượt mở pack.',
          idempotency_conflict: 'Mã giao dịch đã được dùng cho một yêu cầu mở pack khác.',
          invalid_pack_request: 'Yêu cầu mở pack không hợp lệ.',
          invalid_ticket_request: 'Vé Premium chỉ dùng cho Premium Pack ×1.',
          invalid_card_results: 'Catalog thẻ máy chủ không hợp lệ; chưa trừ ví.',
          invalid_card_count: 'Số thẻ trả về không khớp số pack; chưa trừ ví.'
        };

        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const states = await supabaseRestRequest('upo_online_pack_state', {
              select: 'pity_legendary,pity_mythic',
              user_id: 'eq.' + user.id,
              limit: '1'
            });
            const state = (states || [])[0] || { pity_legendary: 0, pity_mythic: 0 };
            const pityLegendary = Math.max(0, Math.min(19, Number(state.pity_legendary) || 0));
            const pityMythic = Math.max(0, Math.min(99, Number(state.pity_mythic) || 0));
            const economy = await loadEconomySettings();
            const customCards = packKey === 'rainbow' ? [] : await loadCustomPackDraws(packKey);
            const opening = ONLINE_PACK_ENGINE.open({
              economy,
              packKey,
              premium,
              packCount,
              usePremiumTicket,
              pityLegendary,
              pityMythic,
              customCards
            });
            const cards = opening.items.map((card) => ({
              card_instance_id: card.id,
              card_id: card.cardId,
              pack_key: card.packKey,
              rarity: card.rarity,
              variant: card.variant,
              base_power: card.basePower,
              power: card.power,
              star_level: 1,
              obtained_via: 'pack',
              economy_environment: UPO_ENVIRONMENT,
              economy_revision: economy.revision,
              card_data: card
            }));
            const result = await supabaseRestRequest('rpc/upo_online_open_packs', {}, {
              method: 'POST',
              body: {
                p_user_id: user.id,
                p_idempotency_key: idempotencyKey,
                p_pack_key: packKey,
                p_is_premium: premium,
                p_pack_count: packCount,
                p_use_premium_ticket: usePremiumTicket,
                p_expected_pity_legendary: pityLegendary,
                p_expected_pity_mythic: pityMythic,
                p_pity_legendary_after: opening.pityAfter.legendary,
                p_pity_mythic_after: opening.pityAfter.mythic,
                p_cards: cards
              }
            });
            if (result && result.ok === false && ['pity_state_changed','economy_settings_changed'].includes(result.error)) {
              continue;
            }
            if (!result || result.ok !== true) {
              const code = result && result.error || 'pack_open_failed';
              const status = ['insufficient_coins','insufficient_premium_tickets','idempotency_conflict'].includes(code) ? 409 : 400;
              return json(res, status, {
                error: messages[code] || 'Máy chủ chưa thể mở pack Online lúc này.',
                code,
                coins_required: result && result.coins_required
              });
            }
            return json(res, 200, result);
          } catch (error) {
            if (error.code === 'SUPABASE_DATA_API' &&
                /upo_online_open_packs|upo_online_pack_state|upo_online_cards|schema cache|function/i.test(String(error.message || ''))) {
              return json(res, 503, { error: 'Chưa cài upo_online_pack_opening_v1.sql sau migration kho Online. Chưa có giao dịch nào được xác nhận.' });
            }
            throw error;
          }
        }
        return json(res, 409, { error: 'Trạng thái Pity vừa thay đổi do một lượt mở khác. Hãy thử lại bằng một giao dịch mới.', code: 'pity_state_changed' });
      }

      // Read-only view of the existing server wallet. This is diagnostic/sync groundwork;
      // it deliberately does not overwrite the browser save or transfer local balances.
      if (req.method === 'GET' && url.pathname === '/api/online/wallet') {
        const wallets = await supabaseRestRequest('wallets', {
          select: 'coins,diamonds,premium_tickets,updated_at',
          player_id: 'eq.' + user.id,
          limit: '1'
        });
        const wallet = (wallets || [])[0] || null;
        return json(res, 200, {
          ok: true,
          wallet: wallet ? {
            coins: Math.max(0, Number(wallet.coins) || 0),
            diamonds: Math.max(0, Number(wallet.diamonds) || 0),
            premium_tickets: Math.max(0, Number(wallet.premium_tickets) || 0),
            updated_at: wallet.updated_at || null
          } : null,
          mode: 'read_only',
          note: 'Ví server hiện có; chưa tự động ghi đè ví trong save trình duyệt.'
        });
      }

      // Server-owned reward cards are imported from immutable reward receipts only.
      // Client-provided collection snapshots are never accepted as inventory evidence.
      if (req.method === 'POST' && url.pathname === '/api/online/inventory/sync-rewards') {
        if (rateLimited(req, 'online-inventory-sync', 10, 60_000, user.id)) {
          return json(res, 429, { error: 'Bạn đồng bộ kho thẻ quá nhanh. Hãy thử lại sau.' });
        }
        const receipts = await supabaseRestRequest('player_reward_receipts', {
          select: 'id,source_type,source_id,card_data,claimed_at',
          player_id: 'eq.' + user.id,
          order: 'claimed_at.asc',
          limit: '1000'
        });
        const enrichedReceipts = await enrichCustomRewardReceipts(receipts || []);
        const rows = [];
        for (const receipt of enrichedReceipts) {
          const card = receipt && receipt.card_data;
          if (!card || typeof card !== 'object' || Array.isArray(card)) continue;
          const cardId = cleanText(card.cardId || card.card_id, 100);
          const packKey = cleanText(card.packKey || card.pack_key, 40);
          const rarity = cleanText(card.rarity, 24);
          const variant = ['Normal','Foil','Holographic','Animated','Aurora','Glitch'].includes(card.variant) ? card.variant : 'Normal';
          const power = Number(card.power ?? card.basePower ?? card.base_power);
          const starLevel = Number(card.starLevel ?? card.star_level ?? 1);
          const obtainedVia = receipt.source_type === 'server_gift' ? 'gift' :
            (receipt.source_type === 'redeem_code' ? 'redeem' :
              (receipt.source_type === 'admin_card' ? 'admin' : ''));
          if (!obtainedVia || !/^[A-Z]{3}-[0-9]{3}$/.test(cardId) ||
              !/^(pokemon|football|meme|basketball|anime_heroes|supercar|rainbow)$/.test(packKey) ||
              !RARITIES.includes(rarity) || !Number.isInteger(power) || power < 0 || power > 600 ||
              !Number.isInteger(starLevel) || starLevel < 1 || starLevel > 10) continue;
          rows.push({
            user_id: user.id,
            card_id: cardId,
            pack_key: packKey,
            rarity,
            variant,
            base_power: Math.max(0, Math.min(600, Math.floor(Number(card.basePower ?? card.base_power ?? power) || 0))),
            power,
            star_level: starLevel,
            obtained_via: obtainedVia,
            source_reference: receipt.source_type === 'admin_card'
              ? 'admin-card:' + String(receipt.source_id)
              : obtainedVia + ':' + String(receipt.source_id),
            acquired_at: receipt.claimed_at || new Date().toISOString(),
            updated_at: new Date().toISOString(),
            card_data: card
          });
        }
        if (rows.length) {
          await supabaseRestRequest('upo_online_cards', { on_conflict: 'user_id,obtained_via,source_reference' }, {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: rows
          });
        }
        const profileRows = await supabaseRestRequest('upo_online_profiles', {
          select: 'verified_card_count,verified_total_power,verified_inventory_updated_at',
          user_id: 'eq.' + user.id,
          limit: '1'
        });
        const verified = (profileRows || [])[0] || {
          verified_card_count: 0, verified_total_power: 0, verified_inventory_updated_at: null
        };
        return json(res, 200, { ok: true, imported_receipts: rows.length,
          card_count: Number(verified.verified_card_count) || 0,
          total_power: Number(verified.verified_total_power) || 0,
          verified_inventory_updated_at: verified.verified_inventory_updated_at || null,
          note: 'Chỉ gồm thẻ quà/redeem và pack Online đã ghi nhận ở máy chủ; pack offline chưa được tính.' });
      }

      if (req.method === 'GET' && url.pathname === '/api/online/inventory') {
        const cards = await supabaseRestRequest('upo_online_cards', {
          select: 'card_instance_id,card_id,pack_key,rarity,variant,base_power,power,star_level,obtained_via,acquired_at,card_data',
          user_id: 'eq.' + user.id,
          order: 'acquired_at.desc',
          limit: '1000'
        });
        return json(res, 200, { ok: true, items: cards || [] });
      }

      if (req.method === 'POST' && url.pathname === '/api/online/evolve') {
        if (rateLimited(req, 'online-evolution', 12, 60_000, user.id)) {
          return json(res, 429, { error: 'Bạn tiến hóa thẻ Online quá nhanh. Hãy thử lại sau.' });
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: 'Dữ liệu tiến hóa không hợp lệ.' });
        }
        const cardInstanceId = String(body.card_instance_id || '').trim();
        const idempotencyKey = String(body.idempotency_key || '').trim();
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!uuidPattern.test(cardInstanceId)) {
          return json(res, 400, { error: 'ID thẻ Online không hợp lệ.' });
        }
        if (!uuidPattern.test(idempotencyKey)) {
          return json(res, 400, { error: 'Thiếu mã giao dịch chống trừ xu lặp. Hãy tạo idempotency_key dạng UUID.' });
        }
        let result;
        try {
          result = await supabaseRestRequest('rpc/upo_online_evolve_card', {}, {
            method: 'POST',
            body: {
              p_user_id: user.id,
              p_idempotency_key: idempotencyKey,
              p_card_instance_id: cardInstanceId
            }
          });
        } catch (error) {
          if (error.code === 'SUPABASE_DATA_API' && /upo_online_evolve_card|schema cache|function/i.test(String(error.message || ''))) {
            return json(res, 503, { error: 'Chưa cài upo_online_evolution_v1.sql trong Supabase. Hãy cài migration sau upo_online_inventory_v1.sql.' });
          }
          throw error;
        }
        if (!result || result.ok !== true) {
          const code = result && result.error;
          const status = code === 'card_not_found' ? 404 :
            (['insufficient_duplicates','insufficient_coins','max_evolution','idempotency_conflict','card_locked'].includes(code) ? 409 : 400);
          const messages = {
            card_not_found:'Không tìm thấy thẻ Online trong kho của tài khoản này.',
            card_locked:'Hãy mở khóa thẻ trước khi tiến hóa.',
            boss_not_evolvable:'Thẻ Boss không thể tiến hóa.',
            max_evolution:'Thẻ đã đạt cấp tiến hóa tối đa 10★.',
            unsupported_rarity:'Độ hiếm của thẻ chưa hỗ trợ tiến hóa.',
            insufficient_duplicates:'Chưa đủ thẻ trùng cùng Card ID và độ hiếm.',
            insufficient_coins:'Ví Online không đủ Coins để tiến hóa.',
            idempotency_conflict:'Mã giao dịch đã được dùng cho một yêu cầu khác.'
          };
          return json(res, status, {
            error: messages[code] || 'Máy chủ chưa thể tiến hóa thẻ Online lúc này.',
            code: code || 'evolution_failed',
            required: result && result.required,
            available: result && result.available,
            coins_required: result && result.coins_required
          });
        }
        try { await adminOperations.recordActivity(user.id, 'evolve_card', 'evolve:' + idempotencyKey); }
        catch (missionError) { console.warn('[UPO Missions] Evolution progress not recorded:', missionError.message); }
        return json(res, 200, result);
      }

      if (req.method === 'GET' && url.pathname === '/api/online/profile') {
        const rows = await supabaseRestRequest('upo_online_profiles', {
          select: 'user_id,display_name,avatar,frame,equipped_title,verified_total_power,verified_card_count,verified_inventory_updated_at,is_public,updated_at',
          user_id: 'eq.' + user.id,
          limit: '1'
        });
        return json(res, 200, { ok: true, profile: (rows || [])[0] || null });
      }

      if (req.method === 'PUT' && url.pathname === '/api/online/profile') {
        if (rateLimited(req, 'online-profile-save', 20, 60_000, user.id)) {
          return json(res, 429, { error: 'Bạn cập nhật hồ sơ quá nhanh. Hãy thử lại sau.' });
        }
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { error: 'Dữ liệu hồ sơ không hợp lệ.' });
        }
        const displayName = cleanText(body.display_name, 22, 'UPO PLAYER');
        const avatar = cleanText(body.avatar, 8, '👑');
        const frame = ['classic', 'gold', 'aurora', 'dongson'].includes(body.frame) ? body.frame : 'classic';
        const equippedTitle = cleanText(body.equipped_title, 40, 'TÂN BINH');
        // POWER/card_count are maintained only by the protected inventory trigger.
        // Never accept browser-supplied totals or overwrite server-calculated aggregates here.
        const isPublic = body.is_public === true;
        const saved = await supabaseRestRequest('upo_online_profiles', { on_conflict: 'user_id' }, {
          method: 'POST',
          prefer: 'resolution=merge-duplicates,return=representation',
          body: {
            user_id: user.id, display_name: displayName, avatar, frame,
            equipped_title: equippedTitle, is_public: isPublic, updated_at: new Date().toISOString()
          }
        });
        return json(res, 200, { ok: true, profile: (saved || [])[0] || null });
      }

      if (req.method === 'GET' && (url.pathname === '/api/online/players' || url.pathname === '/api/online/leaderboard')) {
        if (rateLimited(req, 'online-directory-read', 60, 60_000, user.id)) {
          return json(res, 429, { error: 'Bạn tải danh sách quá nhanh. Hãy thử lại sau.' });
        }
        const leaderboard = url.pathname.endsWith('/leaderboard');
        const query = {
          select: 'display_name,avatar,frame,equipped_title,verified_total_power,verified_card_count,verified_inventory_updated_at',
          is_public: 'eq.true',
          order: leaderboard ? 'verified_total_power.desc,verified_inventory_updated_at.desc,updated_at.desc' : 'display_name.asc',
          limit: String(Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 30)))
        };
        const rawSearch = url.searchParams.get('q') || '';
        const search = cleanText(rawSearch, 22).replace(/[^\p{L}\p{N} _-]/gu, '');
        // A non-empty query that contains no searchable characters must not
        // silently fall back to returning the entire public directory.
        if (!leaderboard && rawSearch.trim() && !search) {
          return json(res, 200, { ok: true, items: [], mode: 'directory' });
        }
        if (!leaderboard && search) query.display_name = 'ilike.*' + search + '*';
        const rows = await supabaseRestRequest('upo_online_profiles', query);
        return json(res, 200, { ok: true, items: rows || [], mode: leaderboard ? 'verified_reward_power' : 'directory' });
      }

      return json(res, 404, { error: 'Không tìm thấy API Online này.' });
    } catch (error) {
      if (error.code === 'SUPABASE_DATA_API') {
        console.error('[UPO Online] Supabase request failed:', error.message);
        return json(res, error.status || 502, { error: 'Dịch vụ UPO Online đang gặp sự cố. Hãy thử lại sau.' });
      }
      return json(res, error.status || 500, { error: error.message || 'Không thể tải UPO Online.' });
    }
  }

  pruneRooms();

  if (req.method === 'GET' && url.pathname === '/api/rooms/public') {
    if (rateLimited(req, 'pvp-public-list', 40, 60_000)) return json(res, 429, { error: 'Bạn làm mới danh sách quá nhanh. Đợi một chút nhé.' });
    const list = [...rooms.values()]
      .filter(r => r.visibility === 'public' && r.status === 'waiting' && r.players[1] === null)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 30)
      .map(r => ({ code:r.code, roomName:r.roomName, host:r.players[0]?.name || 'Player', players:1, maxPlayers:2, status:r.status, createdAt:r.createdAt }));
    return json(res, 200, { ok:true, rooms:list });
  }

  if (req.method === 'GET' && url.pathname === '/api/coop/rooms/public') {
    if (rateLimited(req, 'coop-public-list', 40, 60_000)) return json(res, 429, { error: 'Bạn làm mới danh sách quá nhanh. Đợi một chút nhé.' });
    const list = [...coopRooms.values()]
      .filter(r => r.visibility === 'public' && r.status !== 'finished' && r.turnCount === 0 && r.players.length < 4)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 30)
      .map(r => ({ code:r.code, roomName:r.roomName, bossId:r.bossId, bossName:COOP_BOSSES[r.bossId]?.name || 'Boss', bossEmoji:COOP_BOSSES[r.bossId]?.emoji || '🐉', players:r.players.length, maxPlayers:4, status:r.status, createdAt:r.createdAt }));
    return json(res, 200, { ok:true, rooms:list });
  }

  try {

  // Player Trading (introduced in 12.0): LAN room, two-sided offer review and double confirmation; 12.3 preserves evolved card metadata.
  if (req.method === 'POST' && url.pathname === '/api/trades') {
    if (rateLimited(req, 'trade-create', 8, 60_000)) return json(res, 429, { error:'Bạn tạo phòng giao dịch quá nhanh. Đợi một chút nhé.' });
    if (tradeRooms.size >= MAX_ROOMS) return json(res, 503, { error:'Server đang có quá nhiều phòng giao dịch.' });
    const body = await readBody(req); const code = makeCode(); const token = crypto.randomBytes(32).toString('hex'); const now = Date.now();
    const room = { code, status:'waiting', players:[{token,name:cleanText(body.nickname,16,'Player'),offer:[],confirmed:false},null], createdAt:now, updatedAt:now };
    tradeRooms.set(code,room); return json(res,201,{ok:true,code,token,state:tradeView(room,token)});
  }
  const tradeJoinMatch = url.pathname.match(/^\/api\/trades\/([A-Z0-9]{6})\/join$/i);
  if (req.method === 'POST' && tradeJoinMatch) {
    if (rateLimited(req, 'trade-join', 20, 60_000)) return json(res,429,{error:'Bạn tham gia phòng quá nhanh. Đợi một chút nhé.'});
    const room=tradeRooms.get(tradeJoinMatch[1].toUpperCase()); if(!room)return json(res,404,{error:'Không tìm thấy phòng giao dịch.'});
    if(room.status!=='waiting'||room.players[1])return json(res,409,{error:'Phòng đã có đủ người hoặc đã kết thúc.'});
    const body=await readBody(req); const token=crypto.randomBytes(32).toString('hex'); room.players[1]={token,name:cleanText(body.nickname,16,'Player 2'),offer:[],confirmed:false};room.status='trading';room.updatedAt=Date.now();
    return json(res,200,{ok:true,code:room.code,token,state:tradeView(room,token)});
  }
  const tradeStateMatch=url.pathname.match(/^\/api\/trades\/([A-Z0-9]{6})$/i);
  if(req.method==='GET'&&tradeStateMatch){const room=tradeRooms.get(tradeStateMatch[1].toUpperCase());if(!room)return json(res,404,{error:'Phòng giao dịch không còn tồn tại.'});const token=url.searchParams.get('token');const index=tradePlayerIndex(room,token);if(index<0)return json(res,403,{error:'Mã thành viên không hợp lệ.'});room.updatedAt=Date.now();return json(res,200,tradeView(room,token));}
  const tradeOfferMatch=url.pathname.match(/^\/api\/trades\/([A-Z0-9]{6})\/offer$/i);
  if(req.method==='POST'&&tradeOfferMatch){const room=tradeRooms.get(tradeOfferMatch[1].toUpperCase());if(!room)return json(res,404,{error:'Phòng giao dịch không còn tồn tại.'});const body=await readBody(req);const index=tradePlayerIndex(room,body.token);if(index<0)return json(res,403,{error:'Mã thành viên không hợp lệ.'});if(room.status!=='trading')return json(res,409,{error:'Phòng chưa đủ hai người hoặc đã kết thúc.'});room.players[index].offer=sanitizeTradeOffer(body.offer);room.players.forEach(p=>{if(p)p.confirmed=false;});room.updatedAt=Date.now();return json(res,200,{ok:true,state:tradeView(room,body.token)});}
  const tradeConfirmMatch=url.pathname.match(/^\/api\/trades\/([A-Z0-9]{6})\/confirm$/i);
  if(req.method==='POST'&&tradeConfirmMatch){const room=tradeRooms.get(tradeConfirmMatch[1].toUpperCase());if(!room)return json(res,404,{error:'Phòng giao dịch không còn tồn tại.'});const body=await readBody(req);const index=tradePlayerIndex(room,body.token);if(index<0)return json(res,403,{error:'Mã thành viên không hợp lệ.'});if(room.status!=='trading')return json(res,409,{error:'Giao dịch không còn ở trạng thái chờ xác nhận.'});if(room.players.some(p=>!p||!p.offer.length))return json(res,409,{error:'Cả hai bên phải gửi đề nghị trước khi xác nhận.'});room.players[index].confirmed=true;room.updatedAt=Date.now();if(room.players.every(p=>p.confirmed)){room.status='completed';room.completedAt=Date.now();}return json(res,200,{ok:true,state:tradeView(room,body.token)});}
  const tradeCancelMatch=url.pathname.match(/^\/api\/trades\/([A-Z0-9]{6})\/cancel$/i);
  if(req.method==='POST'&&tradeCancelMatch){const room=tradeRooms.get(tradeCancelMatch[1].toUpperCase());if(!room)return json(res,200,{ok:true});const body=await readBody(req);const index=tradePlayerIndex(room,body.token);if(index<0)return json(res,403,{error:'Mã thành viên không hợp lệ.'});if(room.status==='completed')return json(res,409,{error:'Giao dịch đã hoàn tất, không thể hủy.'});room.status='cancelled';room.updatedAt=Date.now();return json(res,200,{ok:true,state:tradeView(room,body.token)});}

  // Tournament Hub: server-authoritative registration, brackets and two-sided result confirmation.
  if (req.method === 'GET' && url.pathname === '/api/tournaments/public') {
    if (rateLimited(req, 'tournament-public', 30, 60_000)) return json(res, 429, { error: 'Làm mới danh sách giải quá nhanh. Chờ một chút nhé.' });
    const list = [...tournaments.values()].filter(t => t.visibility === 'public' && t.status === 'registration' && t.entrants.length < t.capacity)
      .sort((a,b) => b.createdAt - a.createdAt).slice(0, 40)
      .map(t => ({ code:t.code, name:t.name, format:t.format, playerCount:t.entrants.length, capacity:t.capacity, competitorCount:t.format === 'solo' ? t.entrants.length : t.teams.length, maxCompetitors:t.format === 'solo' ? t.capacity : t.capacity/2, hostName:t.hostName, status:t.status }));
    return json(res, 200, { ok:true, tournaments:list });
  }

  if (req.method === 'POST' && url.pathname === '/api/tournaments') {
    if (rateLimited(req, 'tournament-create', 6, 60_000)) return json(res, 429, { error: 'Bạn tạo giải quá nhanh. Đợi một chút nhé.' });
    if (tournaments.size >= 200) return json(res, 503, { error: 'Máy chủ đã có quá nhiều giải. Thử lại sau.' });
    const body = await readBody(req);
    const format = body.format === 'duo' ? 'duo' : 'solo';
    const visibility = body.visibility === 'public' ? 'public' : 'private';
    const name = cleanText(body.name, 40, 'Ultimate Cup');
    const hostName = cleanText(body.nickname, 16, 'Host');
    const code = makeCode();
    const hostToken = crypto.randomBytes(32).toString('hex');
    const hostEntrantId = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const entrant = { id:hostEntrantId, token:hostToken, name:hostName, teamId:null, createdAt:now };
    const tournament = { code, name, format, visibility, capacity:16, hostName, hostToken, hostEntrantId, entrants:[entrant], teams:[], status:'registration', rounds:[], championId:null, createdAt:now, updatedAt:now };
    let teamInviteCode = null;
    if (format === 'duo') {
      const team = { id:crypto.randomBytes(8).toString('hex'), name:cleanText(body.teamName, 24, `${hostName} Team`), inviteCode:makeInviteCode(tournament), memberIds:[hostEntrantId] };
      entrant.teamId = team.id; tournament.teams.push(team); teamInviteCode = team.inviteCode;
    }
    tournaments.set(code, tournament); persistTournament(tournament);
    return json(res, 201, { ok:true, code, token:hostToken, teamInviteCode, state:tournamentView(tournament, hostToken) });
  }

  const tournamentJoinMatch = url.pathname.match(/^\/api\/tournaments\/([A-Z0-9]{6})\/join$/i);
  if (req.method === 'POST' && tournamentJoinMatch) {
    if (rateLimited(req, 'tournament-join', 25, 60_000)) return json(res, 429, { error: 'Bạn tham gia giải quá nhanh. Chờ một chút nhé.' });
    const tournament = tournaments.get(tournamentJoinMatch[1].toUpperCase());
    if (!tournament) return json(res, 404, { error: 'Không tìm thấy giải đấu.' });
    if (tournament.status !== 'registration') return json(res, 409, { error: 'Giải đã khóa đăng ký hoặc bắt đầu.' });
    if (tournament.entrants.length >= tournament.capacity) return json(res, 409, { error: 'Giải đã đủ 16 người.' });
    const body = await readBody(req);
    const token = crypto.randomBytes(32).toString('hex');
    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const entrant = { id, token, name:cleanText(body.nickname, 16, `Player ${tournament.entrants.length + 1}`), teamId:null, createdAt:now };
    let teamInviteCode = null;
    if (tournament.format === 'solo') {
      if (body.teamInviteCode) return json(res, 400, { error: 'Giải Solo không dùng mã đội.' });
    } else {
      const invite = String(body.teamInviteCode || '').trim().toUpperCase();
      if (invite) {
        const team = tournament.teams.find(t => t.inviteCode === invite);
        if (!team) return json(res, 404, { error: 'Không tìm thấy mã đội.' });
        if (team.memberIds.length >= 2) return json(res, 409, { error: 'Đội này đã đủ 2 thành viên.' });
        team.memberIds.push(id); entrant.teamId = team.id;
      } else {
        if (tournament.teams.length >= tournament.capacity / 2) return json(res, 409, { error: 'Giải đã đủ 8 đội.' });
        const team = { id:crypto.randomBytes(8).toString('hex'), name:cleanText(body.teamName, 24, `${entrant.name} Team`), inviteCode:makeInviteCode(tournament), memberIds:[id] };
        entrant.teamId = team.id; tournament.teams.push(team); teamInviteCode = team.inviteCode;
      }
    }
    tournament.entrants.push(entrant); persistTournament(tournament);
    return json(res, 201, { ok:true, code:tournament.code, token, teamInviteCode, state:tournamentView(tournament, token) });
  }

  const tournamentStateMatch = url.pathname.match(/^\/api\/tournaments\/([A-Z0-9]{6})$/i);
  if (req.method === 'GET' && tournamentStateMatch) {
    const tournament = tournaments.get(tournamentStateMatch[1].toUpperCase());
    if (!tournament) return json(res, 404, { error: 'Giải đấu không còn tồn tại.' });
    const token = url.searchParams.get('token') || '';
    if (tournament.visibility !== 'public' && tournamentPlayerIndex(tournament, token) < 0) return json(res, 403, { error: 'Giải riêng tư cần mã tham gia hợp lệ.' });
    return json(res, 200, tournamentView(tournament, token));
  }

  const tournamentStartMatch = url.pathname.match(/^\/api\/tournaments\/([A-Z0-9]{6})\/start$/i);
  if (req.method === 'POST' && tournamentStartMatch) {
    const tournament = tournaments.get(tournamentStartMatch[1].toUpperCase());
    if (!tournament) return json(res, 404, { error: 'Không tìm thấy giải đấu.' });
    const body = await readBody(req);
    if (typeof body.hostToken !== 'string' || body.hostToken !== tournament.hostToken) return json(res, 403, { error: 'Chỉ chủ giải mới được bắt đầu.' });
    if (tournament.status !== 'registration') return json(res, 409, { error: 'Giải đã bắt đầu hoặc kết thúc.' });
    if (tournament.entrants.length < 2) return json(res, 409, { error: 'Cần ít nhất 2 người tham gia.' });
    if (tournament.format === 'duo' && (tournament.teams.length < 2 || tournament.teams.some(team => team.memberIds.length !== 2))) return json(res, 409, { error: 'Mỗi đội phải đủ 2 thành viên và cần ít nhất 2 đội.' });
    buildTournamentBracket(tournament); persistTournament(tournament);
    return json(res, 200, tournamentView(tournament, body.hostToken));
  }

  const tournamentReportMatch = url.pathname.match(/^\/api\/tournaments\/([A-Z0-9]{6})\/matches\/([A-Z0-9]+)\/report$/i);
  if (req.method === 'POST' && tournamentReportMatch) {
    if (rateLimited(req, 'tournament-report', 20, 60_000)) return json(res, 429, { error: 'Gửi kết quả quá nhanh.' });
    const tournament = tournaments.get(tournamentReportMatch[1].toUpperCase());
    if (!tournament) return json(res, 404, { error: 'Không tìm thấy giải.' });
    const body = await readBody(req);
    const entrantIndex = tournamentPlayerIndex(tournament, body.token);
    if (entrantIndex < 0) return json(res, 403, { error: 'Token người chơi không hợp lệ.' });
    const entrant = tournament.entrants[entrantIndex];
    const match = tournamentMatchForReport(tournament, tournamentReportMatch[2].toUpperCase());
    if (!match) return json(res, 404, { error: 'Không tìm thấy trận đấu.' });
    if (!['pending', 'reporting'].includes(match.status)) return json(res, 409, { error: 'Trận này không nhận báo kết quả nữa.' });
    const competitorId = tournament.format === 'solo' ? entrant.id : entrant.teamId;
    const sideIndex = match.sides.indexOf(competitorId);
    if (sideIndex < 0) return json(res, 403, { error: 'Bạn không thuộc hai bên của trận này.' });
    if (tournament.format === 'duo') {
      const team = tournament.teams.find(x => x.id === entrant.teamId);
      if (!team || team.memberIds[0] !== entrant.id) return json(res, 403, { error: 'Chỉ đội trưởng được xác nhận kết quả ở bản 10.0.0.' });
    }
    const winnerSide = Number(body.winnerSide);
    if (![0,1].includes(winnerSide)) return json(res, 400, { error: 'Chọn bên thắng hợp lệ.' });
    if (match.reports[sideIndex] !== null) return json(res, 409, { error: 'Bên của bạn đã gửi xác nhận.' });
    match.reports[sideIndex] = winnerSide;
    if (match.reports[0] !== null && match.reports[1] !== null) {
      if (match.reports[0] === match.reports[1]) {
        match.status = 'complete'; match.winnerId = match.sides[winnerSide]; match.confirmedAt = Date.now();
      } else {
        match.status = 'disputed';
      }
    } else match.status = 'reporting';
    tournament.logs = tournament.logs || [];
    tournament.logs.push({ at:Date.now(), message:`${entrant.name} đã gửi xác nhận kết quả trận ${match.id}.` });
    propagateTournament(tournament); persistTournament(tournament);
    return json(res, 200, tournamentView(tournament, body.token));
  }

  const tournamentResolveMatch = url.pathname.match(/^\/api\/tournaments\/([A-Z0-9]{6})\/matches\/([A-Z0-9]+)\/resolve$/i);
  if (req.method === 'POST' && tournamentResolveMatch) {
    const tournament = tournaments.get(tournamentResolveMatch[1].toUpperCase());
    if (!tournament) return json(res, 404, { error: 'Không tìm thấy giải.' });
    const body = await readBody(req);
    if (typeof body.hostToken !== 'string' || body.hostToken !== tournament.hostToken) return json(res, 403, { error: 'Chỉ chủ giải mới được xử lý tranh chấp.' });
    const match = tournamentMatchForReport(tournament, tournamentResolveMatch[2].toUpperCase());
    if (!match || match.status !== 'disputed') return json(res, 409, { error: 'Trận không ở trạng thái tranh chấp.' });
    const winnerSide = Number(body.winnerSide);
    if (![0,1].includes(winnerSide) || !match.sides[winnerSide]) return json(res, 400, { error: 'Chọn bên thắng hợp lệ.' });
    match.status = 'complete'; match.winnerId = match.sides[winnerSide]; match.resolvedByHost = true; match.confirmedAt = Date.now();
    propagateTournament(tournament); persistTournament(tournament);
    return json(res, 200, tournamentView(tournament, body.hostToken));
  }

    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      if (rateLimited(req, 'pvp-create', 10, 60_000)) return json(res, 429, { error: 'Tạo phòng quá nhanh. Đợi một phút rồi thử lại.' });
      if (rooms.size >= MAX_ROOMS) return json(res, 503, { error: 'Máy chủ đang có quá nhiều phòng. Thử lại sau.' });
      const body = await readBody(req);
      const deck = parseDeck(body.deck);
      const code = makeCode();
      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const player = { token, name: cleanText(body.nickname, 16, 'Player 1'), deck, lastSeen: now, lastActionAt: 0 };
      const room = {
        code, visibility: body.visibility === 'public' ? 'public' : 'private',
        roomName: cleanText(body.roomName, 32, `${player.name} · PvP`),
        players: [player, null], status: 'waiting', turn: 0, turnNumber: 1,
        hp: [100, 100], shields: [0, 0], used: [[], []], winnerIndex: null, resultReason: '',
        logs: [{ at: now, message: `${player.name} đã tạo phòng. Đang chờ người chơi thứ hai...` }],
        createdAt: now, updatedAt: now
      };
      rooms.set(code, room);
      return json(res, 201, { ok: true, code, token, state: viewFor(room, 0) });
    }

    const joinMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/join$/i);
    if (req.method === 'POST' && joinMatch) {
      if (rateLimited(req, 'pvp-join', 18, 60_000)) return json(res, 429, { error: 'Bạn thử mã phòng quá nhiều lần. Đợi một phút rồi thử lại.' });
      const code = joinMatch[1].toUpperCase();
      const room = rooms.get(code);
      if (!room) return json(res, 404, { error: 'Không tìm thấy phòng. Kiểm tra lại mã phòng.' });
      if (room.players[1]) return json(res, 409, { error: 'Phòng đã đủ hai người chơi.' });
      const body = await readBody(req);
      const deck = parseDeck(body.deck);
      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const player = { token, name: cleanText(body.nickname, 16, 'Player 2'), deck, lastSeen: now, lastActionAt: 0 };
      room.players[1] = player;
      room.status = 'battle';
      room.turn = 0;
      room.turnNumber = 1;
      room.updatedAt = now;
      room.logs.push({ at: now, message: `${player.name} đã tham gia! Trận PvP bắt đầu. ${room.players[0].name} đi trước.` });
      return json(res, 200, { ok: true, code, token, state: viewFor(room, 1) });
    }

    const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})$/i);
    if (req.method === 'GET' && roomMatch) {
      const room = rooms.get(roomMatch[1].toUpperCase());
      if (!room) return json(res, 404, { error: 'Phòng không còn tồn tại hoặc đã hết hạn.' });
      const token = url.searchParams.get('token');
      const playerIndex = getPlayer(room, token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã kết nối không hợp lệ.' });
      room.players[playerIndex].lastSeen = Date.now();
      room.updatedAt = Date.now();
      return json(res, 200, viewFor(room, playerIndex));
    }

    const attackMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/attack$/i);
    if (req.method === 'POST' && attackMatch) {
      const room = rooms.get(attackMatch[1].toUpperCase());
      if (!room) return json(res, 404, { error: 'Phòng không còn tồn tại.' });
      const body = await readBody(req);
      const playerIndex = getPlayer(room, body.token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã kết nối không hợp lệ.' });
      const player = room.players[playerIndex];
      const now = Date.now();
      if (now - player.lastActionAt < 350) return json(res, 429, { error: 'Bạn thao tác quá nhanh. Thử lại nhé.' });
      if (room.status !== 'battle') return json(res, 409, { error: 'Trận đấu chưa sẵn sàng hoặc đã kết thúc.' });
      if (room.turn !== playerIndex) return json(res, 409, { error: 'Chưa đến lượt của bạn.' });
      const cardIndex = Number(body.cardIndex);
      if (!Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= player.deck.length) return json(res, 400, { error: 'Lựa chọn thẻ không hợp lệ.' });
      if (room.used[playerIndex].includes(cardIndex)) return json(res, 409, { error: 'Thẻ này đã được sử dụng.' });

      const card = player.deck[cardIndex];
      const opponentIndex = 1 - playerIndex;
      const skills = {
        Common:    { name: 'Đòn cơ bản', bonus: 0 },
        Uncommon: { name: 'Tăng tốc', bonus: 2 },
        Rare:      { name: 'Xuyên giáp', bonus: 4 },
        Epic:      { name: 'Khiên năng lượng', shield: 12 },
        Legendary: { name: 'Bạo kích', bonus: 8 },
        Mythic:    { name: 'Hút sinh lực', lifesteal: 0.25 },
        Divine:    { name: 'Chúc phúc', heal: 14 },
        Boss:      { name: 'Uy áp Titan', bonus: 12, shield: 10 },
        Secret:       { name: 'Phá vỡ thực tại', bonus: 10, shield: 8 },
        Celestival:   { name: 'Thiên quang', bonus: 12, shield: 10 },
        Transcendent:{ name: 'Siêu việt', bonus: 15, shield: 12 },
        Limited:      { name: 'Hợp thể giới hạn', bonus: 18, shield: 16, heal: 8 }
      };
      const skill = skills[card.rarity] || skills.Common;
      const packSkills = {
        'POKÉMON': { name:'Elemental Surge', bonus:4 }, 'FOOTBALL': { name:'Clutch Finish', bonus:5, heal:2 },
        'MEME': { name:'Chaos Guard', shield:4 }, 'BASKETBALL': { name:'Slam Dunk', bonus:4 },
        'ANIME HEROES': { name:'Awakening Pulse', bonus:4, heal:2 }, 'SUPERCAR': { name:'Nitro Drive', bonus:5 }, 'RAINBOW': { name:'Prismatic Burst', bonus:5 }
      };
      const packSkill = packSkills[String(card.pack || '').toUpperCase()] || { name:'Signature Skill', bonus:0 };
      const starLevel = Math.max(1, Math.min(10, Number(card.starLevel) || 1));
      const awakeningBonus = Math.max(0, starLevel - 5) * 2;
      const damage = Math.max(8, Math.min(70, Math.round(card.power * 0.12) + crypto.randomInt(4, 9) + (skill.bonus || 0) + (packSkill.bonus || 0) + awakeningBonus));
      const absorbed = Math.min(room.shields[opponentIndex], damage);
      room.shields[opponentIndex] -= absorbed;
      const hpDamage = damage - absorbed;
      room.hp[opponentIndex] = Math.max(0, room.hp[opponentIndex] - hpDamage);
      let effects = [];
      const shieldGain = (skill.shield || 0) + (packSkill.shield || 0) + (starLevel >= 8 ? 4 : 0);
      if (shieldGain) {
        room.shields[playerIndex] = Math.min(30, room.shields[playerIndex] + shieldGain);
        effects.push(`nhận ${shieldGain} khiên`);
      }
      const healGain = (skill.heal || 0) + (packSkill.heal || 0) + (starLevel >= 10 ? 5 : 0);
      if (healGain) {
        const before = room.hp[playerIndex];
        room.hp[playerIndex] = Math.min(100, before + healGain);
        if (room.hp[playerIndex] > before) effects.push(`hồi ${room.hp[playerIndex] - before} HP`);
      }
      if (skill.lifesteal) {
        const heal = Math.min(12, Math.floor(hpDamage * skill.lifesteal));
        const before = room.hp[playerIndex];
        room.hp[playerIndex] = Math.min(100, before + heal);
        if (room.hp[playerIndex] > before) effects.push(`hút ${room.hp[playerIndex] - before} HP`);
      }
      room.used[playerIndex].push(cardIndex);
      room.turnNumber += 1;
      player.lastActionAt = now;
      room.updatedAt = now;
      const blockText = absorbed ? ` khiên đỡ ${absorbed}` : '';
      const effectText = effects.length ? ` · ${effects.join(', ')}` : '';
      room.logs.push({ at: now, message: `${player.name} dùng ${card.emoji} ${card.name} · ${skill.name} + ${packSkill.name} · ${starLevel}★: ${damage} sát thương (${hpDamage} HP${blockText})${effectText}.` });
      finishIfNeeded(room);
      if (room.status === 'battle') {
        const next = 1 - playerIndex;
        const nextExhausted = room.used[next].length >= room.players[next].deck.length;
        const currentExhausted = room.used[playerIndex].length >= player.deck.length;
        room.turn = nextExhausted && !currentExhausted ? playerIndex : next;
        if (nextExhausted && currentExhausted) finishIfNeeded(room);
      }
      return json(res, 200, viewFor(room, playerIndex));
    }

    const reactionMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/reaction$/i);
    if (req.method === 'POST' && reactionMatch) {
      const room = rooms.get(reactionMatch[1].toUpperCase());
      if (!room) return json(res, 404, { error: 'Phòng không còn tồn tại.' });
      const body = await readBody(req);
      const playerIndex = getPlayer(room, body.token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã kết nối không hợp lệ.' });
      const player = room.players[playerIndex];
      const now = Date.now();
      if (!REACTIONS.has(body.reaction)) return json(res, 400, { error: 'Biểu cảm không hợp lệ.' });
      if (now - (player.lastReactionAt || 0) < 900) return json(res, 429, { error: 'Chờ một chút trước khi gửi biểu cảm tiếp theo.' });
      if (room.status === 'finished') return json(res, 409, { error: 'Trận đấu đã kết thúc.' });
      player.lastReactionAt = now;
      player.lastSeen = now;
      room.updatedAt = now;
      room.logs.push({ at: now, message: `${player.name}: ${body.reaction}` });
      room.logs = room.logs.slice(-40);
      return json(res, 200, viewFor(room, playerIndex));
    }

    const leaveMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})\/leave$/i);
    if (req.method === 'POST' && leaveMatch) {
      const room = rooms.get(leaveMatch[1].toUpperCase());
      if (!room) return json(res, 200, { ok: true });
      const body = await readBody(req);
      const playerIndex = getPlayer(room, body.token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã kết nối không hợp lệ.' });
      const opponentIndex = 1 - playerIndex;
      if (room.players[opponentIndex] && room.status === 'battle') {
        room.status = 'finished';
        room.winnerIndex = opponentIndex;
        room.resultReason = 'Một người chơi đã rời phòng';
        room.logs.push({ at: Date.now(), message: `${room.players[playerIndex].name} đã rời phòng. ${room.players[opponentIndex].name} thắng trận.` });
      } else {
        rooms.delete(room.code);
      }
      return json(res, 200, { ok: true });
    }

    // CO-OP PvE: shared boss HP; 2-4 players bring up to three cards each.
    if (req.method === 'POST' && url.pathname === '/api/coop/rooms') {
      if (rateLimited(req, 'coop-create', 10, 60_000)) return json(res, 429, { error: 'Tạo party quá nhanh. Đợi một phút rồi thử lại.' });
      if (coopRooms.size >= MAX_ROOMS) return json(res, 503, { error: 'Máy chủ đang có quá nhiều party.' });
      const body = await readBody(req);
      const boss = COOP_BOSSES[body.bossId];
      if (!boss) return json(res, 400, { error: 'Boss Co-op không hợp lệ.' });
      const deck = parseCoopDeck(body.deck);
      const code = makeCode();
      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const player = { token, name: cleanText(body.nickname, 16, 'Player'), deck, hp: 120, used: [], damage: 0, lastSeen: now, lastActionAt: 0, left: false };
      const room = { code, visibility: body.visibility === 'public' ? 'public' : 'private', roomName: cleanText(body.roomName, 32, `${player.name} · Co-op`), bossId: boss.id, bossHp: boss.hp, maxHp: boss.hp, players: [player], status: 'waiting', victory: false, turnCount: 0, logs: [{ at: now, message: `${player.name} đã tạo party săn ${boss.name}. Đang chờ đồng đội...` }], createdAt: now, updatedAt: now };
      coopRooms.set(code, room);
      return json(res, 201, { ok: true, code, token, state: coopViewFor(room, 0) });
    }

    const coopJoinMatch = url.pathname.match(/^\/api\/coop\/rooms\/([A-Z0-9]{6})\/join$/i);
    if (req.method === 'POST' && coopJoinMatch) {
      if (rateLimited(req, 'coop-join', 24, 60_000)) return json(res, 429, { error: 'Bạn thử tham gia quá nhiều lần. Đợi một phút rồi thử lại.' });
      const code = coopJoinMatch[1].toUpperCase();
      const room = coopRooms.get(code);
      if (!room) return json(res, 404, { error: 'Không tìm thấy party Co-op.' });
      if (room.status === 'finished' || room.turnCount > 0 || room.players.length >= 4) return json(res, 409, { error: 'Party đã bắt đầu tấn công hoặc đủ 4 người.' });
      const body = await readBody(req);
      const deck = parseCoopDeck(body.deck);
      const token = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const player = { token, name: cleanText(body.nickname, 16, `Player ${room.players.length + 1}`), deck, hp: 120, used: [], damage: 0, lastSeen: now, lastActionAt: 0, left: false };
      room.players.push(player);
      room.updatedAt = now;
      room.logs.push({ at: now, message: `${player.name} đã nhập party! (${room.players.length}/4)` });
      if (room.players.length >= 2) { room.status = 'battle'; room.logs.push({ at: now, message: '🤝 Đủ đồng đội! Bắt đầu săn Boss!' }); }
      return json(res, 200, { ok: true, code, token, state: coopViewFor(room, room.players.length - 1) });
    }

    const coopRoomMatch = url.pathname.match(/^\/api\/coop\/rooms\/([A-Z0-9]{6})$/i);
    if (req.method === 'GET' && coopRoomMatch) {
      const room = coopRooms.get(coopRoomMatch[1].toUpperCase());
      if (!room) return json(res, 404, { error: 'Party không còn tồn tại hoặc đã hết hạn.' });
      const token = url.searchParams.get('token');
      const playerIndex = coopPlayerIndex(room, token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã thành viên không hợp lệ.' });
      room.players[playerIndex].lastSeen = Date.now(); room.updatedAt = Date.now();
      return json(res, 200, coopViewFor(room, playerIndex));
    }

    const coopAttackMatch = url.pathname.match(/^\/api\/coop\/rooms\/([A-Z0-9]{6})\/attack$/i);
    if (req.method === 'POST' && coopAttackMatch) {
      const room = coopRooms.get(coopAttackMatch[1].toUpperCase());
      if (!room) return json(res, 404, { error: 'Party không còn tồn tại.' });
      const body = await readBody(req);
      const playerIndex = coopPlayerIndex(room, body.token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã thành viên không hợp lệ.' });
      const player = room.players[playerIndex];
      const now = Date.now();
      if (room.status !== 'battle') return json(res, 409, { error: 'Cần ít nhất 2 người để bắt đầu và party chưa ở trạng thái chiến đấu.' });
      if (player.left || player.hp <= 0) return json(res, 409, { error: 'Nhân vật của bạn đã rời trận hoặc hết HP.' });
      if (now - player.lastActionAt < 350) return json(res, 429, { error: 'Chờ một chút trước đòn đánh tiếp theo.' });
      const cardIndex = Number(body.cardIndex);
      if (!Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= player.deck.length) return json(res, 400, { error: 'Lựa chọn thẻ không hợp lệ.' });
      if (player.used.includes(cardIndex)) return json(res, 409, { error: 'Thẻ này đã được dùng trong chuyến farm.' });
      const card = player.deck[cardIndex];
      const boss = COOP_BOSSES[room.bossId];
      room.turnCount += 1;
      const packSkills = {
        'POKÉMON': { name:'Elemental Surge', bonus:12 }, 'FOOTBALL': { name:'Clutch Finish', bonus:18 },
        'MEME': { name:'Chaos Guard', bonus:14 }, 'BASKETBALL': { name:'Slam Dunk', bonus:20 },
        'ANIME HEROES': { name:'Awakening Pulse', bonus:16, heal:6 }, 'SUPERCAR': { name:'Nitro Drive', bonus:22 }, 'RAINBOW': { name:'Prismatic Burst', bonus:20 }
      };
      const packSkill = packSkills[String(card.pack || '').toUpperCase()] || { name:'Signature Skill', bonus:0 };
      const raritySkills = {
        Common:{name:'Đòn cơ bản',bonus:0}, Uncommon:{name:'Tăng tốc',bonus:3},
        Rare:{name:'Xuyên giáp',bonus:6}, Epic:{name:'Khiên năng lượng',bonus:5,heal:2},
        Legendary:{name:'Bạo kích',bonus:9}, Mythic:{name:'Hút sinh lực',bonus:8,heal:3},
        Divine:{name:'Chúc phúc',bonus:8,heal:8}, Boss:{name:'Uy áp Titan',bonus:10,heal:3},
        Secret:{name:'Phá vỡ thực tại',bonus:12}, Celestival:{name:'Thiên quang',bonus:14,heal:4},
        Transcendent:{name:'Siêu việt',bonus:18,heal:5}, Limited:{name:'Hợp thể giới hạn',bonus:22,heal:8}
      };
      const raritySkill = raritySkills[card.rarity] || raritySkills.Common;
      const starLevel = Math.max(1, Math.min(10, Number(card.starLevel) || 1));
      const awakenMultiplier = 1 + Math.min(0.15, Math.max(0, starLevel - 5) * 0.03);
      let damage = Math.max(25, Math.round((card.power * 1.5 + crypto.randomInt(20, 46) + (packSkill.bonus || 0) + (raritySkill.bonus || 0)) * awakenMultiplier));
      let special = `${raritySkill.name} + ${packSkill.name}${starLevel >= 10 ? ' · Ultimate Skill' : starLevel >= 8 ? ' · Aura' : starLevel >= 6 ? ' · Awakened' : ''}`;
      if (boss.id === 'pokemon' && room.turnCount % 3 === 0) { damage = Math.floor(damage * 0.8); special += ' · Long Giáp giảm 20% sát thương.'; }
      if (boss.id === 'meme' && crypto.randomInt(100) < 20) { damage = Math.floor(damage * 0.55); special += ' · Meme RNG làm đòn đánh chệch hướng!'; }
      if (boss.id === 'anime_heroes' && room.turnCount % 3 === 0) { damage = Math.floor(damage * 0.72); special += ' · Void Shield hấp thụ 28% sát thương!'; }
      room.bossHp = Math.max(0, room.bossHp - damage);
      const skillHeal = (packSkill.heal || 0) + (raritySkill.heal || 0);
      if (skillHeal) { const healed = Math.min(skillHeal, 100 - player.hp); player.hp += healed; if (healed > 0) special += ` · hồi ${healed} HP`; }
      if (starLevel >= 10) { const healed = Math.min(5, 100 - player.hp); player.hp += healed; if (healed > 0) special += ` · Ultimate hồi ${healed} HP`; }
      player.used.push(cardIndex); player.damage += damage; player.lastActionAt = now; player.lastSeen = now;
      room.logs.push({ at: now, message: `${player.name} dùng ${card.emoji} ${card.name} (${card.rarity}) gây ${damage} sát thương.${special ? ' ' + special : ''}` });
      if (room.bossHp <= 0) {
        room.status = 'finished'; room.victory = true;
        room.logs.push({ at: now, message: `🏆 CẢ ĐỘI ĐÃ HẠ ${boss.name}! Tất cả thành viên trong party nhận thưởng.` });
      } else {
        const nitroOverdrive = boss.id === 'supercar' && room.turnCount % 4 === 0;
        let retaliation = crypto.randomInt(12, 23) + (boss.id === 'football' && room.turnCount % 2 === 0 ? 7 : 0) + (boss.id === 'basketball' ? Math.floor(room.turnCount / 3) * 2 : 0) + (nitroOverdrive ? 12 : 0);
        player.hp = Math.max(0, player.hp - retaliation);
        const retaliationNote = nitroOverdrive ? ' · Nitro Overdrive tăng thêm 12 sát thương!' : '';
        room.logs.push({ at: now, message: `${boss.name} phản công ${player.name}, gây ${retaliation} sát thương.${retaliationNote} ${player.name} còn ${player.hp} HP.` });
        const allUnable = room.players.every(p => p.left || p.hp <= 0 || p.used.length >= p.deck.length);
        if (allUnable) { room.status = 'finished'; room.victory = false; room.logs.push({ at: now, message: '💥 Cả đội đã cạn HP hoặc hết thẻ. Boss trụ vững lần này.' }); }
      }
      room.logs = room.logs.slice(-60); room.updatedAt = now;
      return json(res, 200, coopViewFor(room, playerIndex));
    }

    const coopLeaveMatch = url.pathname.match(/^\/api\/coop\/rooms\/([A-Z0-9]{6})\/leave$/i);
    if (req.method === 'POST' && coopLeaveMatch) {
      const room = coopRooms.get(coopLeaveMatch[1].toUpperCase());
      if (!room) return json(res, 200, { ok: true });
      const body = await readBody(req);
      const playerIndex = coopPlayerIndex(room, body.token);
      if (playerIndex < 0) return json(res, 403, { error: 'Mã thành viên không hợp lệ.' });
      room.players[playerIndex].left = true; room.players[playerIndex].hp = 0; room.updatedAt = Date.now();
      room.logs.push({ at: Date.now(), message: `${room.players[playerIndex].name} đã rời party.` });
      if (room.status === 'waiting' && playerIndex === 0) { coopRooms.delete(room.code); return json(res, 200, { ok: true }); }
      if (room.status === 'battle' && room.players.every(p => p.left || p.hp <= 0 || p.used.length >= p.deck.length)) { room.status = 'finished'; room.victory = false; room.logs.push({ at: Date.now(), message: 'Party không còn thành viên có thể chiến đấu.' }); }
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'Không tìm thấy API này.' });
  } catch (error) {
    return json(res, error.status || 500, { error: error.message || 'Lỗi máy chủ.' });
  }
  } catch (error) {
    console.error('[UPO HTTP] Request failed:', error && error.message ? error.message : error);
    if (!res.headersSent) return json(res, error.status || 500, { error: error.message || 'Lỗi máy chủ.' });
    if (!res.writableEnded) res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log('\n🏆 ULTIMATE PACK OPENER 13.1.3 COMPACT UI SERVER');
  console.log(`Local:  http://localhost:${PORT}`);
  const isPrivateIPv4 = (address) => {
    const octets = address.split('.').map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    return octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
  };
  for (const [interfaceName, items] of Object.entries(os.networkInterfaces())) {
    for (const item of (items || [])) {
      if ((item.family === 'IPv4' || item.family === 4) && !item.internal && isPrivateIPv4(item.address)) {
        console.log(`LAN [${interfaceName}]: http://${item.address}:${PORT}`);
      }
    }
  }
  console.log('\nWi-Fi: PC và điện thoại mở cùng địa chỉ LAN ở trên.');
  console.log('Riêng tư: mời bằng mã. Công khai: người trong cùng LAN thấy phòng trong danh sách.');
  console.log('PvP 1v1 + Co-op PvE 2–4 người + Tournament Solo/Duo tối đa 16 người + Player Trading LAN 1v1.');
  console.log('UPO 13.1.3: Compact UI / Mobile Revolution; 7 pack / 462 thẻ; Weekend Gift Center, CUOITUANVUIVE Redeem Code and one-time Premium Ticket; Smart Card Search, Collection Album 2.0, Boss Mastery and Card Showcase; 11 bậc hiếm; Evolution 10★; Card Flip 2.0; Legendary+ Celebration; Pack Shop; 5 Solo Bosses / 6 Co-op Bosses; PvP, Co-op, Trading, Tournament; POWER 600.');
  console.log('Tournament lưu trong tournaments.v10.json; giữ cửa sổ này mở trong khi chơi.');
  console.log('Chỉ dùng Wi-Fi tin cậy; không bật port forwarding hoặc chia sẻ server ra Internet.\n');
});
