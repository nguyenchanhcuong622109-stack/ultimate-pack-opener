'use strict';

const PLAYSTYLE_MODES = new Set(['none', 'tendency', 'fixed']);
const PLAYSTYLE_KEYS = new Set([
  'speed', 'aggressive', 'defensive', 'balanced', 'control', 'synergy'
]);

function normalizeCustomCardPlaystyle(body, power) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const mode = String(input.playstyle_mode || 'none');
  if (!PLAYSTYLE_MODES.has(mode)) {
    throw Object.assign(new Error('Playstyle Mode không hợp lệ.'), { status: 400 });
  }
  if (mode === 'none') {
    return { playstyle_mode: 'none', playstyle_key: null };
  }
  const key = String(input.playstyle_key || '');
  if (!PLAYSTYLE_KEYS.has(key)) {
    throw Object.assign(new Error('Hãy chọn một Playstyle hợp lệ cho thẻ.'), { status: 400 });
  }
  return {
    playstyle_mode: mode,
    playstyle_key: key
  };
}

function isCustomCardPlaystyleEligible(power, mode) {
  return Number.isInteger(Number(power)) && Number(power) >= 400 &&
    (mode === 'tendency' || mode === 'fixed');
}

module.exports = {
  PLAYSTYLE_MODES,
  PLAYSTYLE_KEYS,
  normalizeCustomCardPlaystyle,
  isCustomCardPlaystyleEligible
};
