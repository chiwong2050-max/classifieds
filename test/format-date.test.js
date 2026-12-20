'use strict';

/**
 * Tests for config.formatDateTokens.
 *
 * The formatter must replace every token in a single pass: an already-substituted
 * month name (Dec / Mar / May) must never be re-matched by the `D` or `M` token
 * rules, otherwise "16 Dec 2026" turns into "16 16ec 2026" and "Mar" into "3ar".
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');

test('formatDateTokens renders short month names without corrupting them', () => {
  const dec = new Date(2026, 11, 16); // 16 December 2026
  const mar = new Date(2026, 2, 15);  // 15 March 2026
  const may = new Date(2026, 4, 5);   // 5 May 2026

  assert.equal(config.formatDateTokens(dec, 'D MMM YYYY'), '16 Dec 2026');
  assert.equal(config.formatDateTokens(dec, 'MMM D, YYYY'), 'Dec 16, 2026');
  assert.equal(config.formatDateTokens(mar, 'D MMM YYYY'), '15 Mar 2026');
  assert.equal(config.formatDateTokens(mar, 'MMM D, YYYY'), 'Mar 15, 2026');
  assert.equal(config.formatDateTokens(may, 'D MMM YYYY'), '5 May 2026');
  assert.equal(config.formatDateTokens(may, 'MMM D, YYYY'), 'May 5, 2026');
});

test('formatDateTokens renders long month names (MMMM)', () => {
  const dec = new Date(2026, 11, 1);
  const mar = new Date(2026, 2, 1);
  const may = new Date(2026, 4, 1);

  assert.equal(config.formatDateTokens(dec, 'MMMM'), 'December');
  assert.equal(config.formatDateTokens(mar, 'MMMM'), 'March');
  assert.equal(config.formatDateTokens(may, 'MMMM'), 'May');
});

test('formatDateTokens renders numeric tokens', () => {
  const dec = new Date(2026, 11, 16);

  assert.equal(config.formatDateTokens(dec, 'DD/MM/YYYY'), '16/12/2026');
  assert.equal(config.formatDateTokens(dec, 'D/M/YY'), '16/12/26');
});
