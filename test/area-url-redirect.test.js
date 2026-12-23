'use strict';

/**
 * Misspelled town URLs correct to the real area page.
 *
 * "dickie beach qld" is a real Search Console query for Dicky Beach, so the
 * misspelled URL must not be a dead end. The correction is only made when the
 * closest town is a confident match AND that town really has a page.
 *
 * The route helper is unit-tested here against a throwaway area tree (no
 * server, no network, no real data).
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-town-redirect-'));
const AREAS = path.join(TMP, 'areas');
const QLD = path.join(AREAS, 'au', 'qld');
fs.mkdirSync(QLD, { recursive: true });

// The real page exists for Dicky Beach; Mooloolaba is only in the index, so a
// correction to it must be refused (it would be a second dead end).
fs.writeFileSync(
  path.join(QLD, 'dicky-beach.json'),
  JSON.stringify({
    name: 'Dicky Beach',
    state: 'qld',
    country: 'au',
    lga: 'Sunshine Coast Region',
    wiki: {
      extract: 'Dicky Beach is a coastal suburb in the Sunshine Coast Region, Queensland.',
      title: 'Dicky Beach',
      url: 'https://en.wikipedia.org/wiki/Dicky_Beach',
    },
  })
);
fs.writeFileSync(
  path.join(QLD, '_index.json'),
  JSON.stringify([
    { slug: 'dicky-beach', name: 'Dicky Beach', population: 1000, postcode: '4551' },
    { slug: 'mooloolaba', name: 'Mooloolaba', population: 8000, postcode: '4557' },
  ])
);

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = AREAS;
process.env.SESSION_SECRET = 'test-secret';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.AREA_PAGES_ENABLED;

const { correctTownPath } = require('../src/routes/listings');

test('misspelled town URLs correct to the real area page', () => {
  // The real-world case: "dickie beach" -> Dicky Beach.
  assert.equal(correctTownPath(['au', 'qld', 'dickie-beach']), '/au/qld/dicky-beach/');
  // A real category segment is kept.
  assert.equal(correctTownPath(['au', 'qld', 'dickie-beach', 'for-sale']), '/au/qld/dicky-beach/for-sale/');
});

test('only confident, resolvable, unambiguous matches redirect', () => {
  // The URL is already the real town page: the route resolves it normally.
  assert.equal(correctTownPath(['au', 'qld', 'dicky-beach']), null);
  // A real category path is not a town typo.
  assert.equal(correctTownPath(['au', 'qld', 'jobs']), null);
  // Unknown state: never guess.
  assert.equal(correctTownPath(['au', 'zz', 'dickie-beach']), null);
  // Too few segments.
  assert.equal(correctTownPath(['au', 'qld']), null);
  // A category that does not exist: keep the 404 instead of dropping it.
  assert.equal(correctTownPath(['au', 'qld', 'dickie-beach', 'not-a-category']), null);
  // Mooloolaba is in the index but has no page: never redirect into a 404.
  assert.equal(correctTownPath(['au', 'qld', 'mooloolabah']), null);
  // Nothing close enough: stay a 404 instead of guessing.
  assert.equal(correctTownPath(['au', 'qld', 'zzzzzz']), null);
});
