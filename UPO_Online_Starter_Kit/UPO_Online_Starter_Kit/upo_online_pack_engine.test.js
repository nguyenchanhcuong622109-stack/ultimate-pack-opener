'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPackEngine } = require('./upo_online_pack_engine');

const databasePath = path.join(__dirname, 'upo11_card_database.json');

test('loads the complete seven-pack catalog without changing the source database', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  assert.equal(engine.packs.length, 7);
  assert.equal(engine.totalCards, 462);
  assert.deepEqual(engine.packs.map((pack) => pack.key).sort(), [
    'anime_heroes', 'basketball', 'football', 'meme', 'pokemon', 'rainbow', 'supercar'
  ]);
});

test('opens ten server-generated cards for every supported pack including Rainbow', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  for (const packKey of ['pokemon', 'football', 'meme', 'basketball', 'anime_heroes', 'supercar', 'rainbow']) {
    const result = engine.open({
      packKey, premium: false, packCount: 1,
      pityLegendary: 0, pityMythic: 0
    });
    assert.equal(result.items.length, 10);
    assert.equal(result.coinsCost, engine.packs.find((pack) => pack.key === packKey).priceCoins);
    for (const card of result.items) {
      assert.match(card.cardId, /^[A-Z]{3}-[0-9]{3}$/);
      assert.equal(card.packKey, packKey);
      assert.ok(card.power >= 50 && card.power <= 600);
      assert.equal(card.starLevel, 1);
      assert.equal(card.evolutionLevel, 1);
      assert.ok(['Normal', 'Foil', 'Holographic', 'Animated', 'Aurora', 'Glitch'].includes(card.variant));
    }
  }
});

test('applies Rainbow-only custom-card rules without leaking into other packs', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const customCards = [{
    card_id: 'CUS-007', name: 'Prismatic Admin Card', emoji: '🌈',
    rarity: 'Common', power: 579, pack_key: 'rainbow',
    drop_weight: 100, version: 1, is_active: true
  }];
  const rainbow = engine.open({
    packKey: 'rainbow', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, customCards
  });
  assert.ok(rainbow.items.every((card) => card.cardId === 'CUS-007' && card.packKey === 'rainbow'));
  assert.ok(rainbow.items.every((card) => card.power === 579 && card.isCustomCard === true));
  const pokemon = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, customCards
  });
  assert.ok(pokemon.items.every((card) => card.cardId !== 'CUS-007'));
});

test('uses Admin custom-card POWER and configured per-pack drop probability', () => {
  const engine = createPackEngine({
    databasePath,
    randomInt: (min) => min,
    randomUUID: () => '11111111-1111-4111-8111-111111111111'
  });
  const customCards = [{
    card_id: 'CUS-001', name: 'UPO Custom Hero', emoji: '🌟',
    rarity: 'Common', power: 587, pack_key: 'pokemon',
    drop_weight: 100, version: 2, is_active: true,
    description: 'Thẻ được tạo bởi Card Creator.'
  }];
  const result = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, customCards
  });
  assert.equal(result.items.length, 10);
  assert.ok(result.items.every((card) => card.cardId === 'CUS-001'));
  assert.ok(result.items.every((card) => card.power === 587 && card.basePower === 587));
  assert.ok(result.items.every((card) => card.isCustomCard === true && card.customCardVersion === 2));
});

test('does not apply custom cards configured for another pack or rarity', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const customCards = [{
    card_id: 'CUS-002', name: 'Wrong Pack Custom', emoji: '🪐',
    rarity: 'Common', power: 500, pack_key: 'football',
    drop_weight: 100, version: 1, is_active: true
  }];
  const result = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, customCards
  });
  assert.ok(result.items.every((card) => card.cardId !== 'CUS-002'));
});

test('uses the existing Premium pricing and bundle discounts', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const open = (packCount) => engine.open({
    packKey: 'pokemon', premium: true, packCount,
    pityLegendary: 0, pityMythic: 0
  });
  assert.equal(open(1).coinsCost, 200);
  assert.equal(open(5).coinsCost, 960);
  assert.equal(open(10).coinsCost, 1840);
  assert.equal(open(5).items.length, 50);
  assert.equal(open(10).items.length, 100);
});

test('Premium Ticket is limited to one Premium pack and does not debit Coins', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const result = engine.open({
    packKey: 'football', premium: true, packCount: 1, usePremiumTicket: true,
    pityLegendary: 0, pityMythic: 0
  });
  assert.equal(result.coinsCost, 0);
  assert.equal(result.premiumTicketsCost, 1);
  assert.throws(() => engine.open({
    packKey: 'football', premium: false, packCount: 1, usePremiumTicket: true
  }), /Premium Ticket/);
  assert.throws(() => engine.open({
    packKey: 'football', premium: true, packCount: 5, usePremiumTicket: true
  }), /Premium Ticket/);
});

test('Legendary and Mythic pity guarantees are applied on the next draw', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const legendary = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 19, pityMythic: 0
  });
  assert.ok(['Legendary', 'Mythic', 'Divine', 'Secret', 'Celestival', 'Transcendent', 'Limited']
    .includes(legendary.items[0].rarity));
  const mythic = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 19, pityMythic: 99
  });
  assert.ok(['Mythic', 'Divine', 'Secret', 'Celestival', 'Transcendent', 'Limited']
    .includes(mythic.items[0].rarity));
});

test('catalog has pack-local Limited cards and six-tier card finishes', () => {
  const engine = createPackEngine({
    databasePath,
    randomInt: (min, max) => (max === 100000 ? max - 1 : min)
  });
  const result = engine.open({
    packKey: 'pokemon', premium: true, packCount: 1,
    pityLegendary: 0, pityMythic: 0
  });
  assert.equal(result.items[0].rarity, 'Limited');
  assert.equal(result.items[0].packKey, 'pokemon');
  assert.equal(result.items[0].power, 600);
});

test('uses Admin-controlled Online economy prices, Premium multiplier and drop weights', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const economy = {
    pack_prices: { pokemon: 222, football: 150, meme: 75, basketball: 125, anime_heroes: 188, supercar: 188, rainbow: 333 },
    premium_multiplier: 3,
    premium_discount_5: 0.10,
    premium_discount_10: 0.20,
    standard_weights: {
      Common: 0, Uncommon: 0, Rare: 0, Epic: 0, Legendary: 0,
      Mythic: 100, Divine: 0, Secret: 0, Celestival: 0, Transcendent: 0, Limited: 0
    },
    premium_weights: {
      Common: 0, Uncommon: 0, Rare: 0, Epic: 0, Legendary: 0,
      Mythic: 100, Divine: 0, Secret: 0, Celestival: 0, Transcendent: 0, Limited: 0
    }
  };
  const standard = engine.open({ packKey: 'pokemon', premium: false, packCount: 1, economy });
  const premium1 = engine.open({ packKey: 'pokemon', premium: true, packCount: 1, economy });
  const premium5 = engine.open({ packKey: 'pokemon', premium: true, packCount: 5, economy });
  const premium10 = engine.open({ packKey: 'pokemon', premium: true, packCount: 10, economy });
  assert.equal(standard.coinsCost, 222);
  assert.equal(premium1.coinsCost, 666);
  assert.equal(premium5.coinsCost, 2997);
  assert.equal(premium10.coinsCost, 5328);
  assert.ok(standard.items.every((card) => card.rarity === 'Mythic'));
  assert.ok(premium1.items.every((card) => card.rarity === 'Mythic'));
});

test('Rainbow x4 Luck boosts non-Common rarity weights for Standard and Premium only', () => {
  const makeEngine = () => createPackEngine({
    databasePath,
    randomUUID: () => '11111111-1111-4111-8111-111111111111',
    randomInt: (min, max) => max === 160000 ? 80000 : min
  });
  const weights = (rareKey) => ({
    Common: 80, Uncommon: 0, Rare: 0, Epic: 0, Legendary: 0,
    Mythic: 0, Divine: 0, Secret: 0, Celestival: 0, Transcendent: 0, Limited: 0,
    [rareKey]: 20
  });
  const economy = {
    pack_prices: { rainbow: 250, pokemon: 100 },
    premium_multiplier: 2,
    premium_discount_5: 0.04,
    premium_discount_10: 0.08,
    standard_weights: weights('Rare'),
    premium_weights: weights('Epic'),
    rainbow_standard_weights: weights('Rare'),
    rainbow_premium_weights: weights('Epic')
  };
  const rainbowStandard = makeEngine().open({
    packKey: 'rainbow', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  const rainbowPremium = makeEngine().open({
    packKey: 'rainbow', premium: true, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  const legacy = makeEngine().open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  assert.ok(rainbowStandard.items.every((card) => card.rarity === 'Rare'));
  assert.ok(rainbowPremium.items.every((card) => card.rarity === 'Epic'));
  assert.ok(legacy.items.every((card) => card.rarity === 'Common'));
  assert.equal(rainbowStandard.coinsCost, 250);
  assert.equal(rainbowPremium.coinsCost, 500);
  assert.ok(rainbowStandard.items.every((card) => card.power >= 120 && card.power <= 159));
});

test('uses separate Rainbow Standard and Premium drop rates and Admin price', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  const weights = (rarity) => ({
    Common: 0, Uncommon: 0, Rare: 0, Epic: 0, Legendary: 0,
    Mythic: 0, Divine: 0, Secret: 0, Celestival: 0, Transcendent: 0, Limited: 0,
    [rarity]: 100
  });
  const economy = {
    pack_prices: { rainbow: 333, pokemon: 222 },
    premium_multiplier: 3,
    premium_discount_5: 0.10,
    premium_discount_10: 0.20,
    standard_weights: weights('Common'),
    premium_weights: weights('Common'),
    rainbow_standard_weights: weights('Mythic'),
    rainbow_premium_weights: weights('Secret')
  };
  const rainbowStandard = engine.open({
    packKey: 'rainbow', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  const rainbowPremium = engine.open({
    packKey: 'rainbow', premium: true, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  const legacyStandard = engine.open({
    packKey: 'pokemon', premium: false, packCount: 1,
    pityLegendary: 0, pityMythic: 0, economy
  });
  assert.equal(rainbowStandard.coinsCost, 333);
  assert.equal(rainbowPremium.coinsCost, 999);
  assert.ok(rainbowStandard.items.every((card) => card.rarity === 'Mythic'));
  assert.ok(rainbowPremium.items.every((card) => card.rarity === 'Secret'));
  assert.equal(legacyStandard.coinsCost, 222);
  assert.ok(legacyStandard.items.every((card) => card.rarity === 'Common'));
});

test('rejects unsupported pack counts and unknown pack names', () => {
  const engine = createPackEngine({ databasePath, randomInt: (min) => min });
  assert.throws(() => engine.open({ packKey: 'pokemon', packCount: 3 }), /×1, ×5 and ×10/);
  assert.throws(() => engine.open({ packKey: 'unknown', packCount: 1 }), /Unknown pack/);
});


test('all inline game JavaScript parses without executing browser code', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  let checked = 0;
  for (const match of scripts) {
    const attributes = match[1] || '';
    const source = match[2] || '';
    if (/\bsrc\s*=/i.test(attributes) || !source.trim()) continue;
    if (/\btype\s*=\s*["'](?:application\/json|application\/ld\+json)["']/i.test(attributes)) continue;
    assert.doesNotThrow(() => new Function(source), 'Inline script #' + (checked + 1) + ' must parse.');
    checked += 1;
  }
  assert.ok(checked >= 2, 'Expected to check the game and Online scripts.');
});

test('main game pack opening consumes the public Admin Economy configuration', () => {
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  assert.ok(server.includes("url.pathname === '/api/game/economy'"));
  assert.ok(server.includes('premium_discount_5: economy.premium_discount_5'));
  assert.ok(server.includes('standard_weights: economy.standard_weights'));
  assert.ok(server.includes('rainbow_standard_weights: economy.rainbow_standard_weights'));
  assert.ok(server.includes('rainbow_premium_weights: economy.rainbow_premium_weights'));
  assert.ok(html.includes('function applyServerGameEconomy(config)'));
  assert.ok(html.includes('WEIGHTS=standard;PREMIUM_WEIGHTS=premium;'));
  assert.ok(html.includes('rainbow_standard_weights:Object.fromEntries(rainbowStandard)'));
  assert.ok(html.includes("const GAME_ECONOMY_PACK_KEYS=['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow']"));
  assert.ok(html.includes("Number(weight)*(rarity==='Common'?1:4)"));
  assert.ok(html.includes('x4 LUCK'));
  assert.ok(html.includes('DATA[key].cost=prices[key]'));
  assert.ok(html.includes('function adminPremiumDiscount(count)'));
  assert.ok(html.includes('economyReady=false'));
});

test('Home Standard pack selector labels update from the live Admin Economy values', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  assert.ok(html.includes('function updateStandardPackEconomyUI('));
  assert.ok(html.includes("document.querySelectorAll('.pack[data-pack]')"));
  assert.ok(html.includes("label.textContent=money(pack.cost)+' xu · '+pack.cards.length+' thẻ · STANDARD'"));
  assert.ok(html.includes('updateStandardPackEconomyUI();'));
  assert.ok(html.includes('updateStandardPackEconomyUI(key);'));
});

test('Rainbow catalog, Online selection and Admin Economy controls are connected', () => {
  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  const rainbow = database.cards.filter((card) => card.pack_key === 'rainbow');
  assert.equal(rainbow.length, 66);
  assert.equal(rainbow.filter((card) => card.rarity === 'Limited').length, 2);
  assert.deepEqual(rainbow.map((card) => card.card_id), Array.from({ length: 66 }, (_, i) => 'RNB-' + String(i + 1).padStart(3, '0')));
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(html.includes('data-pack="rainbow"'));
  assert.ok(html.includes('<option value="rainbow">🌈 RAINBOW · x4 LUCK · 250 Coins</option>'));
  assert.ok(server.includes("rainbow: 'RAINBOW'"));
  assert.ok(server.includes('rainbowStandardWeights'));
  assert.ok(server.includes('rainbowPremiumWeights'));
  assert.ok(server.includes('data-cc-pack=') && server.includes('rainbow'));
  assert.ok(server.includes("!['pokemon','football','meme','basketball','anime_heroes','supercar','rainbow'].includes(packKey)"));
  assert.ok(server.includes("'RAINBOW': { name:'Prismatic Burst'"));

});

test('publisher events are directly reachable and refresh from the public server feed', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(html.includes('id="eventsOpen"'));
  assert.ok(html.includes('id="publisherEventsPanel"'));
  assert.ok(html.includes('id="serverEventRefresh"'));
  assert.ok(server.includes("url.pathname === '/api/player/events'"));
  assert.ok(server.includes("url.pathname === '/api/player/events/claim'"));
  assert.ok(server.includes("'rpc/claim_server_event_v1'"));
});

test('password recovery has server-side Auth routes and a dedicated player UI', () => {
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, 'ultimate_pack_opener.html'), 'utf8');
  assert.ok(server.includes("url.pathname === '/api/auth/recover'"));
  assert.ok(server.includes("url.pathname === '/api/auth/password/update'"));
  assert.ok(server.includes('/auth/v1/recover'));
  assert.ok(server.includes('/auth/v1/user'));
  assert.ok(server.includes('PUBLIC_APP_URL'));
  assert.ok(html.includes('id="playerForgotPasswordButton"'));
  assert.ok(html.includes('id="playerPasswordRecoverySubmit"'));
  assert.ok(html.includes("type!=='recovery'"));
});


test('Admin card reward receipts sync idempotently into Online inventory', () => {
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(server.includes("(receipt.source_type === 'admin_card' ? 'admin' : '')"));
  assert.ok(server.includes("'admin-card:' + String(receipt.source_id)"));
  assert.ok(server.includes("on_conflict: 'user_id,obtained_via,source_reference'"));
});
