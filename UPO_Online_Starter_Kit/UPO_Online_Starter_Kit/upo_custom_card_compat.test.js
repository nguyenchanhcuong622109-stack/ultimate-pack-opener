'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;
const html = fs.readFileSync(path.join(ROOT, 'ultimate_pack_opener.html'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function loadBrowserCardKey() {
  const start = html.indexOf('function isCustomCardRecord(c)');
  const end = html.indexOf('function packKeyFromName', start);
  assert.notEqual(start, -1, 'custom-card identity helper should exist');
  assert.notEqual(end, -1, 'card identity helper block should have a clear end');
  const context = {};
  vm.runInNewContext(
    html.slice(start, end) + '\nglobalThis.__cardKey = cardKey;\nglobalThis.__isCustomCardRecord = isCustomCardRecord;',
    context
  );
  return context;
}

function loadTradeSanitizer() {
  const start = server.indexOf('function sanitizeTradeOffer(input)');
  const end = server.indexOf('\nfunction tradeView', start);
  assert.notEqual(start, -1, 'trade sanitizer should exist');
  assert.notEqual(end, -1, 'trade sanitizer block should have a clear end');
  const rarities = [
    'Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic',
    'Divine', 'Boss', 'Secret', 'Celestival', 'Transcendent', 'Limited'
  ];
  const cleanText = (value, max, fallback = '') => {
    const text = value == null ? '' : String(value).trim();
    return (text || fallback).slice(0, max);
  };
  const context = { RARITIES: rarities, cleanText };
  vm.runInNewContext(
    server.slice(start, end) + '\nglobalThis.__sanitizeTradeOffer = sanitizeTradeOffer;',
    context
  );
  return context.__sanitizeTradeOffer;
}

test('custom duplicates use stable Card ID while retaining rarity and finish distinctions', () => {
  const context = loadBrowserCardKey();
  const original = {
    cardId: 'CUS-001', isCustomCard: true, name: 'Storm Dragon',
    pack: 'POKÉMON', rarity: 'Epic', variant: 'Normal'
  };
  const renamedAndMoved = {
    cardId: 'CUS-001', isCustomCard: true, name: 'Tempest Dragon',
    pack: 'ANIME HEROES', rarity: 'Epic', variant: 'Normal'
  };

  assert.equal(context.__isCustomCardRecord(original), true);
  assert.equal(context.__cardKey(original), context.__cardKey(renamedAndMoved));
  assert.notEqual(context.__cardKey(original), context.__cardKey({ ...renamedAndMoved, cardId: 'CUS-002' }));
  assert.notEqual(context.__cardKey(original), context.__cardKey({ ...renamedAndMoved, rarity: 'Legendary' }));
  assert.notEqual(context.__cardKey(original), context.__cardKey({ ...renamedAndMoved, variant: 'Foil' }));
  assert.notEqual(
    context.__cardKey({ name: 'Pikachu', pack: 'POKÉMON', rarity: 'Common', variant: 'Normal' }),
    context.__cardKey({ name: 'Pikachu', pack: 'FOOTBALL', rarity: 'Common', variant: 'Normal' })
  );
});

test('custom cards with no duplicate are still listed in the Evolution Forge', () => {
  assert.match(
    html,
    /evolutionDuplicates\(c\)\.length>0\|\|isCustomCardRecord\(c\)/,
    'custom card should be visible so the UI can explain its missing materials'
  );
});

test('player trade sends custom card metadata and server sanitizer preserves it', () => {
  assert.match(html, /isCustomCard:isCustomCardRecord\(c\)/);
  assert.match(html, /customCardVersion:c\.customCardVersion\|\|1/);
  assert.match(html, /visualMotif:c\.visualMotif\|\|''/);
  assert.match(html, /animationDurationMs:c\.animationDurationMs\|\|5000/);

  const sanitizeTradeOffer = loadTradeSanitizer();
  const sanitized = sanitizeTradeOffer([{
    id: 'owned-copy-1',
    cardId: 'CUS-001',
    name: 'Storm Dragon',
    emoji: '🐉',
    rarity: 'Epic',
    pack: 'POKÉMON',
    packKey: 'pokemon',
    variant: 'Animated',
    power: 300,
    basePower: 250,
    starLevel: 3,
    evolutionLevel: 3,
    customCardVersion: 4,
    visualMotif: 'Blue storm aura',
    animationDurationMs: 7200,
    animationId: 'UAS-CUSTOM-CUS-001',
    animationScene: 'A dragon surrounded by storm clouds.'
  }])[0];

  assert.equal(sanitized.cardId, 'CUS-001');
  assert.equal(sanitized.isCustomCard, true);
  assert.equal(sanitized.customCardVersion, 4);
  assert.equal(sanitized.visualMotif, 'Blue storm aura');
  assert.equal(sanitized.animationDurationMs, 7200);
  assert.equal(sanitized.variant, 'Animated');

  const standard = sanitizeTradeOffer([{
    id: 'owned-copy-2', cardId: 'PKM-001', name: 'Pikachu',
    rarity: 'Common', pack: 'POKÉMON', variant: 'Normal'
  }])[0];
  assert.equal(standard.isCustomCard, false);
  assert.equal(standard.customCardVersion, 1);
});

test('trade sanitizer still blocks Boss cards and duplicate offered IDs', () => {
  const sanitizeTradeOffer = loadTradeSanitizer();
  assert.throws(
    () => sanitizeTradeOffer([{ id: 'boss-1', cardId: 'BOS-001', rarity: 'Boss' }]),
    /Boss/
  );
  assert.throws(
    () => sanitizeTradeOffer([
      { id: 'same-id', cardId: 'CUS-001', rarity: 'Epic' },
      { id: 'same-id', cardId: 'CUS-001', rarity: 'Epic' }
    ]),
    /trùng/
  );
});
