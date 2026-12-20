'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeCustomCardPlaystyle,
  isCustomCardPlaystyleEligible
} = require('./upo_custom_card_playstyle');

test('legacy Card Creator payload defaults to None without changing old cards', () => {
  assert.deepEqual(normalizeCustomCardPlaystyle({}, 500), {
    playstyle_mode: 'none',
    playstyle_key: null
  });
  assert.equal(isCustomCardPlaystyleEligible(500, 'none'), false);
});

test('Tendency saves a selected style and is eligible at POWER 400', () => {
  assert.deepEqual(normalizeCustomCardPlaystyle({
    playstyle_mode: 'tendency', playstyle_key: 'speed'
  }, 400), {
    playstyle_mode: 'tendency',
    playstyle_key: 'speed'
  });
  assert.equal(isCustomCardPlaystyleEligible(400, 'tendency'), true);
});

test('Fixed mode saves its own style but remains ineligible below POWER 400', () => {
  assert.deepEqual(normalizeCustomCardPlaystyle({
    playstyle_mode: 'fixed', playstyle_key: 'control'
  }, 399), {
    playstyle_mode: 'fixed',
    playstyle_key: 'control'
  });
  assert.equal(isCustomCardPlaystyleEligible(399, 'fixed'), false);
  assert.equal(isCustomCardPlaystyleEligible(600, 'unsupported'), false);
  assert.equal(isCustomCardPlaystyleEligible(400.5, 'fixed'), false);
});

test('None mode clears a previously selected style', () => {
  assert.deepEqual(normalizeCustomCardPlaystyle({
    playstyle_mode: 'none', playstyle_key: 'speed'
  }, 600), {
    playstyle_mode: 'none',
    playstyle_key: null
  });
});

test('invalid modes and style keys are rejected', () => {
  assert.throws(() => normalizeCustomCardPlaystyle({
    playstyle_mode: 'random', playstyle_key: 'speed'
  }, 600), /Playstyle Mode/);
  assert.throws(() => normalizeCustomCardPlaystyle({
    playstyle_mode: 'fixed'
  }, 600), /Playstyle hợp lệ/);
  assert.throws(() => normalizeCustomCardPlaystyle({
    playstyle_mode: 'tendency', playstyle_key: 'admin'
  }, 600), /Playstyle hợp lệ/);
});
