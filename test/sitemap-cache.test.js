'use strict';

/**
 * Sitemap cache: build speed and event-loop behaviour.
 *
 * The area tree is walked ONCE and cached, so a crawler request must never pay
 * for the scan again. This test builds a synthetic tree, warms the cache, then
 * asserts every sitemap request (index + child) answers well under the 500 ms
 * budget, and that the scan yields to the event loop instead of blocking it.
 *
 * Runs against a throwaway area directory and DB; no test touches the network
 * or the tracked fixtures. Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-sitemap-'));
const AREAS_TMP = path.join(TMP, 'areas');

// A synthetic area tree big enough that a scan takes real work: 6 states x 200
// towns. Each town has a Wikipedia summary and three directory businesses, so
// it is indexable under the one rule.
const STATES = ['nsw', 'vic', 'qld', 'sa', 'wa', 'tas'];
const PER_STATE = 200;
for (const state of STATES) {
  const dir = path.join(AREAS_TMP, 'au', state);
  fs.mkdirSync(dir, { recursive: true });
  const index = [];
  for (let i = 0; i < PER_STATE; i += 1) {
    const slug = `${state}-town-${i}`;
    fs.writeFileSync(
      path.join(dir, `${slug}.json`),
      JSON.stringify({
        name: `${state.toUpperCase()} Town ${i}`,
        state,
        country: 'au',
        wiki: {
          extract: `${slug} is a town in the region.`,
          title: slug,
          url: `https://en.wikipedia.org/wiki/${slug}`,
          licence: 'CC BY-SA 4.0',
        },
        population: { value: 1000 + i, year: 2021 },
        businesses: [
          { name: 'Bakery', category: 'bakery', url: 'https://example.org/a' },
          { name: 'Books', category: 'books', url: 'https://example.org/b' },
          { name: 'Motors', category: 'cars', url: 'https://example.org/c' },
        ],
        updated: '2026-01-01',
      })
    );
    index.push({ slug, name: `Town ${i}`, population: 1000 + i, postcode: '3000' });
  }
  fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify(index));
}

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = AREAS_TMP;
process.env.SESSION_SECRET = 'test-secret';
process.env.MAIL_TRANSPORT = 'console';
process.env.AREA_PAGES_INDEXING = 'true';
delete process.env.AREA_PAGES_ENABLED;
delete process.env.ADS_ENABLED;

const sitemapCache = require('../src/utils/sitemapCache');
const app = require('../src/server');

// The brief's budget for any sitemap response, warm or cold after start.
const BUDGET_MS = 500;

test('sitemap cache build speed and event-loop yielding', async (t) => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(`${base}${p}`);
    return { status: res.status, body: await res.text() };
  };

  try {
    await t.test('the area scan yields to the event loop instead of blocking it', async () => {
      sitemapCache.reset();
      // Queued before the scan starts, so it fires at the first yield point.
      let yielded = false;
      setImmediate(() => {
        yielded = true;
      });
      const facts = await sitemapCache.scanFacts('au');
      assert.ok(yielded, 'the scan handed control back to the event loop');
      assert.equal(facts.length, STATES.length * PER_STATE);
      assert.ok(facts.every((f) => f.businesses === 3));
    });

    await t.test('warmed index and child sitemaps answer within the budget', async () => {
      sitemapCache.reset();
      await sitemapCache.warmDefault();

      // First request after start up ("cold", but the scan already ran).
      const coldStart = Date.now();
      const index = await get('/sitemap-index.xml');
      const coldMs = Date.now() - coldStart;
      assert.equal(index.status, 200);
      assert.match(index.body, /sitemap-au-vic\.xml/);
      assert.match(index.body, /sitemap\.xml/);
      assert.ok(coldMs < BUDGET_MS, `cold index answered in ${coldMs}ms (budget ${BUDGET_MS}ms)`);

      // Warm repeat reads of the index and a per-state child.
      let slowest = 0;
      for (let i = 0; i < 5; i += 1) {
        const t0 = Date.now();
        const res = await get('/sitemap-index.xml');
        slowest = Math.max(slowest, Date.now() - t0);
        assert.equal(res.status, 200);
      }
      assert.ok(slowest < BUDGET_MS, `warm index answered in ${slowest}ms (budget ${BUDGET_MS}ms)`);

      const childStart = Date.now();
      const child = await get('/sitemap-au-vic.xml');
      const childMs = Date.now() - childStart;
      assert.equal(child.status, 200);
      assert.match(child.body, /\/au\/vic\/vic-town-0\//);
      assert.equal((child.body.match(/<url>/g) || []).length, PER_STATE);
      assert.ok(childMs < BUDGET_MS, `warm child sitemap answered in ${childMs}ms (budget ${BUDGET_MS}ms)`);

      // eslint-disable-next-line no-console
      console.log(`[sitemap-cache] cold index ${coldMs}ms, warm index ${slowest}ms, warm child ${childMs}ms`);
    });

    await t.test('the cache is reused across a rebuild (no scan on the hot path)', async () => {
      // A second read must not re-scan: the memoised facts promise is reused.
      const first = sitemapCache.factsFor('au');
      const second = sitemapCache.factsFor('au');
      assert.equal(first, second, 'the same facts promise is reused, not rebuilt');
      assert.deepEqual(await first, await second);
    });

    // --- Restart behaviour: the first request after a cold start -----------
    await t.test('a saved cache makes the first request after a cold start instant', async () => {
      // Build once so a finished snapshot is written to disk, then simulate a
      // fresh process: drop everything from memory and read only what is saved.
      sitemapCache.reset();
      await sitemapCache.warmAll();
      sitemapCache.reset(); // cold start: memory is empty again
      sitemapCache.loadFromDisk(); // ...and the saved copy is loaded back first

      const t0 = Date.now();
      const res = await get('/sitemap-index.xml');
      const ms = Date.now() - t0;
      assert.equal(res.status, 200, 'a saved copy means the crawler is never told to wait');
      assert.match(res.body, /sitemap-au-vic\.xml/);
      assert.ok(ms < BUDGET_MS, `cold-start index answered in ${ms}ms (budget ${BUDGET_MS}ms)`);
      // eslint-disable-next-line no-console
      console.log(`[sitemap-cache] cold-start (from disk) index ${ms}ms`);
    });

    await t.test('a request during a rebuild is served the old copy instantly', async () => {
      // A ready copy is already in memory from the previous test; kick off a
      // rebuild and answer a request while it runs - without waiting for it.
      const rebuild = sitemapCache.warmAll();
      const t0 = Date.now();
      const res = await get('/sitemap-index.xml');
      const ms = Date.now() - t0;
      assert.equal(res.status, 200);
      assert.match(res.body, /sitemap-au-vic\.xml/);
      assert.ok(ms < BUDGET_MS, `index during a rebuild answered in ${ms}ms (budget ${BUDGET_MS}ms)`);
      await rebuild;
    });

    await t.test('every enabled country is warmed on boot, not only the default', async () => {
      // Start from nothing at all (no memory, no saved copy) so the boot path
      // has to warm each enabled country rather than load a ready file.
      fs.rmSync(path.join(TMP, 'sitemap-cache'), { recursive: true, force: true });
      sitemapCache.reset();
      sitemapCache.start(); // boot: load (nothing) then rebuild EVERY country
      await sitemapCache.warmAll(); // let the background warm finish
      const ready = sitemapCache.readyCountries();
      assert.ok(ready.includes('au'), `AU is warmed on boot (ready: ${ready.join(', ') || 'none'})`);
      assert.ok(ready.includes('us'), `US is warmed on boot (ready: ${ready.join(', ') || 'none'})`);
    });
  } finally {
    server.close();
  }
});
