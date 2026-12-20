'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PACK_KEYS = new Set(['pokemon', 'football', 'meme', 'basketball', 'anime_heroes', 'supercar', 'rainbow']);
const RARITY_ORDER = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Divine', 'Secret', 'Celestival', 'Transcendent', 'Limited'];
// These are the live UPO 13.1.x game weights. The older JSON metadata has a stale
// Premium Limited value, so the engine intentionally follows the current game UI constants.
const STANDARD_WEIGHTS = [
  ['Common', 35], ['Uncommon', 23], ['Rare', 20], ['Epic', 12], ['Legendary', 6],
  ['Mythic', 2.5], ['Divine', 0.9], ['Secret', 0.45], ['Celestival', 0.12],
  ['Transcendent', 0.025], ['Limited', 0.005]
];
const PREMIUM_WEIGHTS = [
  ['Common', 34], ['Uncommon', 24], ['Rare', 18.5], ['Epic', 11.5], ['Legendary', 7],
  ['Mythic', 3], ['Divine', 1.2], ['Secret', 0.55], ['Celestival', 0.18],
  ['Transcendent', 0.05], ['Limited', 0.02]
];
const VARIANT_WEIGHTS = [
  ['Normal', 88.5], ['Foil', 7], ['Holographic', 2.5],
  ['Animated', 0.5], ['Aurora', 1], ['Glitch', 0.5]
];

function intInRange(value, min, max, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(label + ' is outside the allowed range.');
  }
  return n;
}

function weightedPick(entries, randomInt) {
  const scaled = entries.map(([key, weight]) => [key, Math.round(weight * 1000)]);
  const total = scaled.reduce((sum, item) => sum + item[1], 0);
  let cursor = randomInt(0, total);
  for (const [key, weight] of scaled) {
    cursor -= weight;
    if (cursor < 0) return key;
  }
  return scaled[scaled.length - 1][0];
}

function createPackEngine(options = {}) {
  const databasePath = options.databasePath || path.join(__dirname, 'upo11_card_database.json');
  const randomInt = options.randomInt || crypto.randomInt;
  const randomUUID = options.randomUUID || crypto.randomUUID;
  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  if (!database || !Array.isArray(database.cards) || !Array.isArray(database.packs)) {
    throw new Error('UPO card catalogue is incomplete.');
  }
  if (database.cards.length !== Number(database.total_base_cards)) {
    throw new Error('UPO card catalogue total does not match its metadata.');
  }

  const packConfig = new Map(database.packs.map((pack) => [pack.key, pack]));
  const cardsByPack = new Map();
  for (const packKey of PACK_KEYS) {
    const config = packConfig.get(packKey);
    if (!config || !Number.isInteger(Number(config.price_coins)) || Number(config.price_coins) < 1) {
      throw new Error('Missing or invalid pack configuration: ' + packKey);
    }
    const cards = database.cards.filter((card) => card.pack_key === packKey);
    if (cards.length !== Number(config.card_count) || !cards.length) {
      throw new Error('Card count mismatch for pack: ' + packKey);
    }
    if (cards.some((card) => !/^[A-Z]{3}-[0-9]{3}$/.test(card.card_id || '') || !card.name || !card.emoji || !card.rarity)) {
      throw new Error('Invalid card metadata in pack: ' + packKey);
    }
    cardsByPack.set(packKey, cards);
  }

  // Match the active UPO 13.1.x game code. The checked-in v12.8.4 JSON
  // metadata still says Limited=400, but the live generatedPower() function
  // uses Limited=600 under the current global POWER cap.
  const powerRanges = {
    Common: [50, 79],
    Uncommon: [80, 119],
    Rare: [120, 159],
    Epic: [160, 199],
    Legendary: [200, 239],
    Mythic: [240, 279],
    Divine: [280, 319],
    Boss: [320, 339],
    Secret: [330, 349],
    Celestival: [350, 374],
    Transcendent: [375, 399],
    Limited: [600, 600]
  };
  for (const rarity of RARITY_ORDER) {
    const range = powerRanges[rarity];
    if (!Array.isArray(range) || range.length !== 2 ||
        !Number.isInteger(Number(range[0])) || !Number.isInteger(Number(range[1])) ||
        Number(range[0]) < 0 || Number(range[1]) > 600 || Number(range[0]) > Number(range[1])) {
      throw new Error('Missing or invalid POWER range for rarity: ' + rarity);
    }
  }

  function drawOne(packKey, premium, pity, economyWeights, customCards = []) {
    const weights = economyWeights || (premium ? PREMIUM_WEIGHTS : STANDARD_WEIGHTS);
    let eligible = weights;
    if (pity.mythic >= 99) {
      eligible = weights.filter(([rarity]) => RARITY_ORDER.indexOf(rarity) >= RARITY_ORDER.indexOf('Mythic'));
    } else if (pity.legendary >= 19) {
      eligible = weights.filter(([rarity]) => RARITY_ORDER.indexOf(rarity) >= RARITY_ORDER.indexOf('Legendary'));
    }
    const rarity = weightedPick(eligible, randomInt);
    let pool;
    if (rarity === 'Limited') {
      pool = cardsByPack.get(packKey).filter((card) => card.rarity === 'Limited');
    } else if (rarity === 'Celestival' || rarity === 'Transcendent') {
      pool = cardsByPack.get(packKey).filter((card) => card.rarity !== 'Limited');
    } else {
      pool = cardsByPack.get(packKey).filter((card) => card.rarity === rarity);
    }
    if (!pool.length) pool = cardsByPack.get(packKey).filter((card) => card.rarity === 'Common');
    if (!pool.length) throw new Error('No eligible cards for pack ' + packKey + ' and rarity ' + rarity + '.');

    const candidates = (Array.isArray(customCards) ? customCards : []).filter((card) =>
      card && card.pack_key === packKey && card.rarity === rarity &&
      card.is_active !== false && Number.isFinite(Number(card.drop_weight)) &&
      Number(card.drop_weight) > 0 && Number.isInteger(Number(card.power)) &&
      Number(card.power) >= 10 && Number(card.power) <= 600 &&
      /^[A-Z]{3}-[0-9]{3}$/.test(String(card.card_id || '')) &&
      String(card.name || '').trim() && String(card.emoji || '').trim()
    );
    const customWeights = candidates.map((card) => Math.max(0, Math.round(Number(card.drop_weight) * 10000)));
    const customTotal = Math.min(1000000, customWeights.reduce((sum, weight) => sum + weight, 0));
    let customSource = null;
    if (customTotal > 0 && randomInt(0, 1000000) < customTotal) {
      let cursor = randomInt(0, customTotal);
      for (let index = 0; index < candidates.length; index += 1) {
        cursor -= customWeights[index];
        if (cursor < 0) { customSource = candidates[index]; break; }
      }
      if (!customSource) customSource = candidates[candidates.length - 1];
    }

    const variant = weightedPick(VARIANT_WEIGHTS, randomInt);
    const id = randomUUID();
    const pack = packConfig.get(packKey);
    if (customSource) {
      const basePower = Number(customSource.power);
      const cleanName = String(customSource.name);
      return {
        id,
        cardId: String(customSource.card_id),
        name: cleanName,
        emoji: String(customSource.emoji),
        rarity,
        pack: pack.name,
        packKey,
        fav: false,
        favorite: false,
        power: basePower,
        basePower,
        starLevel: 1,
        evolutionLevel: 1,
        variant,
        description: String(customSource.description || (cleanName + ' là thẻ tùy chỉnh của UPO.')),
        visualMotif: '',
        animationId: 'UAS-CUSTOM-' + String(customSource.card_id),
        animationScene: cleanName + ' xuất hiện trong một cảnh riêng của UPO.',
        animationDurationMs: 5000,
        isCustomCard: true,
        customCardVersion: Math.max(1, Number(customSource.version) || 1)
      };
    }
    const source = pool[randomInt(0, pool.length)];
    const powerRange = powerRanges[rarity];
    const basePower = randomInt(Number(powerRange[0]), Number(powerRange[1]) + 1);
    const cleanName = String(source.name);
    const animationId = source.animation_id || ('UAS-' + packKey.toUpperCase() + '-' + cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, '-'));
    return {
      id,
      cardId: source.card_id,
      name: cleanName,
      emoji: source.emoji,
      rarity,
      pack: pack.name,
      packKey,
      fav: false,
      favorite: false,
      power: basePower,
      basePower,
      starLevel: 1,
      evolutionLevel: 1,
      variant,
      description: source.description || (cleanName + ' là thẻ sưu tập thuộc ' + pack.name + '.'),
      visualMotif: source.visual_motif || '',
      animationId,
      animationScene: source.animation_scene || (cleanName + ' xuất hiện trong một cảnh riêng của ' + pack.name + '.'),
      animationDurationMs: Number(source.animation_duration_ms) || 5000
    };
  }

  function open(request = {}) {
    const packKey = String(request.packKey || '');
    if (!PACK_KEYS.has(packKey)) throw new RangeError('Unknown pack.');
    const packCount = intInRange(request.packCount, 1, 10, 'Pack count');
    if (![1, 5, 10].includes(packCount)) throw new RangeError('Only ×1, ×5 and ×10 are available.');
    const premium = request.premium === true;
    const usePremiumTicket = request.usePremiumTicket === true;
    const pity = {
      legendary: intInRange(request.pityLegendary ?? 0, 0, 19, 'Legendary pity'),
      mythic: intInRange(request.pityMythic ?? 0, 0, 99, 'Mythic pity')
    };
    const economy = request.economy && typeof request.economy === 'object' ? request.economy : {};
    const defaultPrice = Number(packConfig.get(packKey).price_coins);
    const configuredPrice = economy.pack_prices && economy.pack_prices[packKey] !== undefined
      ? Number(economy.pack_prices[packKey]) : defaultPrice;
    if (!Number.isFinite(configuredPrice) || configuredPrice < 1) {
      throw new RangeError('Invalid economy pack pricing.');
    }

    if (packKey === 'rainbow') {
      if (premium || usePremiumTicket || packCount !== 1) {
        throw new RangeError('Rainbow is a fixed-content bundle: Standard ×1 only; Premium, tickets and multi-packs are unavailable.');
      }
      const fixedBundle = packConfig.get('rainbow').fixed_bundle_cards;
      if (!Array.isArray(fixedBundle) || fixedBundle.length !== 10) {
        throw new Error('Rainbow fixed bundle manifest must contain exactly 10 cards.');
      }
      const items = fixedBundle.map((entry) => {
        const source = cardsByPack.get('rainbow').find((card) => card.card_id === entry.card_id);
        const power = Number(entry.power);
        if (!source || !Number.isInteger(power) || power < 10 || power > 600 || entry.variant !== 'Normal') {
          throw new Error('Rainbow fixed bundle manifest contains an invalid card.');
        }
        return {
          id: randomUUID(),
          cardId: source.card_id,
          name: String(source.name),
          emoji: String(source.emoji),
          rarity: String(source.rarity),
          pack: packConfig.get('rainbow').name,
          packKey: 'rainbow',
          fav: false,
          favorite: false,
          power,
          basePower: power,
          starLevel: 1,
          evolutionLevel: 1,
          variant: 'Normal',
          description: String(source.description || ''),
          visualMotif: String(source.visual_motif || ''),
          animationId: String(source.animation_id || ('UAS-RNB-' + source.card_id)),
          animationScene: String(source.animation_scene || (source.name + ' xuất hiện trong Rainbow Bundle.')),
          animationDurationMs: Number(source.animation_duration_ms) || 5000
        };
      });
      return {
        packKey: 'rainbow',
        premium: false,
        packCount: 1,
        cardCount: items.length,
        coinsCost: Math.floor(configuredPrice),
        premiumTicketsCost: 0,
        pityAfter: { legendary: pity.legendary, mythic: pity.mythic },
        items
      };
    }

    if (usePremiumTicket && (!premium || packCount !== 1)) {
      throw new RangeError('A Premium Ticket can only be used for one Premium pack.');
    }
    const weightObject = premium ? economy.premium_weights : economy.standard_weights;
    const fallbackWeights = premium ? PREMIUM_WEIGHTS : STANDARD_WEIGHTS;
    const configuredWeights = weightObject && typeof weightObject === 'object'
      ? RARITY_ORDER.map((rarity) => [rarity, Number(weightObject[rarity])])
      : fallbackWeights;
    if (configuredWeights.some((entry) => !Number.isFinite(entry[1]) || entry[1] < 0) ||
        configuredWeights.reduce((total, entry) => total + entry[1], 0) <= 0) {
      throw new RangeError('Invalid economy rarity weights.');
    }
    const items = [];
    for (let index = 0; index < packCount * 10; index += 1) {
      const card = drawOne(packKey, premium, pity, configuredWeights, request.customCards);
      const rarityIndex = RARITY_ORDER.indexOf(card.rarity);
      pity.legendary = rarityIndex >= RARITY_ORDER.indexOf('Legendary') ? 0 : pity.legendary + 1;
      pity.mythic = rarityIndex >= RARITY_ORDER.indexOf('Mythic') ? 0 : pity.mythic + 1;
      items.push(card);
    }
    const multiplier = premium ? Number(economy.premium_multiplier ?? 2) : 1;
    const discount = premium && packCount === 5
      ? Number(economy.premium_discount_5 ?? 0.04)
      : (premium && packCount === 10 ? Number(economy.premium_discount_10 ?? 0.08) : 0);
    if (!Number.isFinite(multiplier) || multiplier < 1 ||
        !Number.isFinite(discount) || discount < 0 || discount >= 1) {
      throw new RangeError('Invalid economy pack pricing.');
    }
    const coinsCost = usePremiumTicket ? 0 : Math.floor(configuredPrice * multiplier * packCount * (1 - discount));
    return {
      packKey,
      premium,
      packCount,
      cardCount: items.length,
      coinsCost,
      premiumTicketsCost: usePremiumTicket ? 1 : 0,
      pityAfter: { legendary: pity.legendary, mythic: pity.mythic },
      items
    };
  }
  return {
    open,
    packs: database.packs.map((pack) => ({
      key: pack.key,
      name: pack.name,
      priceCoins: Number(pack.price_coins),
      cardCount: Number(pack.card_count)
    })),
    totalCards: database.cards.length
  };
}

module.exports = { createPackEngine };
