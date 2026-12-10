'use strict';

/**
 * JOB 5 crawler safety: cached public pages and a gentle bot rate limit.
 *
 * Covers:
 *   - public area/category pages carry `Cache-Control: public, s-maxage=...,
 *     stale-while-revalidate=...` so a burst of AI traffic is served from cache;
 *   - the per-query search page is never cached that way;
 *   - one known crawler that exceeds ~2 requests a second gets HTTP 429 with a
 *     Retry-After header, while ordinary visitors are never affected.
 *
 * Everything runs against throwaway directories; no test touches the real
 * database, the tracked fixtures or the network.
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-crawler-'));
const AREAS_TMP = path.join(TMP, 'areas');
const dir = path.join(AREAS_TMP, 'au', 'vic');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  path.join(dir, 'bendigo.json'),
  JSON.stringify({
    name: 'Bendigo',
    state: 'vic',
    country: 'au',
    wiki: {
      extract: 'Bendigo is an Australian city in north-central Victoria.',
      title: 'Bendigo',
      url: 'https://en.wikipedia.org/wiki/Bendigo',
    },
    businesses: [
      { name: 'A', category: 'x', url: 'https://example.org/a' },
      { name: 'B', category: 'x', url: 'https://example.org/b' },
      { name: 'C', category: 'x', url: 'https://example.org/c' },
    ],
  })
);

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = AREAS_TMP;
process.env.SESSION_SECRET = 'test-secret';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.ADS_ENABLED;

const app = require('../src/server');

test('crawler safety: caching and rate limiting', async (t) => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, ua) => fetch(`${base}${p}`, { headers: ua ? { 'User-Agent': ua } : {} });

  try {
    await t.test('public area and category pages are cached for crawlers', async () => {
      for (const p of ['/au/vic/bendigo/', '/au/vic/bendigo/jobs/', '/au/vic/', '/au/']) {
        const res = await get(p);
        const cc = res.headers.get('cache-control') || '';
        assert.match(cc, /public/, `${p} should be public`);
        assert.match(cc, /s-maxage=3600/, `${p} should set s-maxage`);
        assert.match(cc, /stale-while-revalidate/, `${p} should allow stale-while-revalidate`);
      }
    });

    await t.test('the CSP allows Wikimedia thumbnails used on area photos', async () => {
      const res = await get('/au/vic/bendigo/');
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /img-src[^;]*https:\/\/upload\.wikimedia\.org/, 'original uploads are allowed');
      assert.match(csp, /img-src[^;]*https:\/\/thumb\.wikimedia\.org/, 'thumbnail host is allowed');
    });

    await t.test('the per-query search page is not edge-cached', async () => {
      const res = await get('/search?q=bike');
      const cc = res.headers.get('cache-control') || '';
      assert.doesNotMatch(cc, /s-maxage/);
    });

    await t.test('a crawler over ~2 requests a second gets 429 + Retry-After', async () => {
      const ua = 'GPTBot/1.0 (+https://openai.com/gptbot)';
      const a = await get('/robots.txt', ua);
      const b = await get('/robots.txt', ua);
      const c = await get('/robots.txt', ua);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(c.status, 429, 'the third request in the same second is throttled');
      assert.ok(c.headers.get('retry-after'), 'a Retry-After header is present');
    });

    await t.test('ordinary visitors are never rate limited', async () => {
      for (let i = 0; i < 6; i += 1) {
        const res = await get('/robots.txt', `Mozilla/5.0 (test ${i})`);
        assert.equal(res.status, 200);
      }
    });
  } finally {
    server.close();
  }
});
