'use strict';

/**
 * AI-search discoverability features.
 *
 * These run real HTTP against a throwaway database (no network, no real data):
 *   - the sitemap carries each page's *real* last-changed date, never a blanket
 *     "today", and ad-detail URLs live in a capped child sitemap referenced by
 *     /sitemap-index.xml (so no file approaches the 50,000-URL limit);
 *   - robots.txt welcomes the named AI crawlers on public pages while keeping
 *     them (and everyone else) out of private, search, filter and sort URLs;
 *   - /llms.txt is plain text with a real name, summary and key-page links;
 *   - the home and hub pages show an "At a glance" block with true database
 *     counts and three related-question links;
 *   - the IndexNow notifier is a no-op without a key and batches/dedupes with
 *     one when it is configured (its network call is stubbed, never real).
 *
 * Run with: `npm test` (node --test).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// --- Isolate the app from real data ----------------------------------------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-ai-search-'));

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.resolve(__dirname, 'fixtures/areas');
process.env.SESSION_SECRET = 'test-secret';
process.env.MAIL_TRANSPORT = 'console';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.ADS_ENABLED;
delete process.env.INDEXNOW_KEY;

const db = require('../src/db');
const ads = require('../src/db/ads');
const config = require('../src/config');
const indexnow = require('../src/services/indexnow');
const app = require('../src/server');

let server;

before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// --- Tiny HTTP client (real requests; explicit Host for multi-market) ------
function httpRequest(method, reqPath, opts = {}) {
  const { host = 'au.listnear.app', headers = {} } = opts;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        method,
        path: reqPath,
        setHost: false,
        headers: { Host: host, ...headers },
      },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { out += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const get = (reqPath, opts) => httpRequest('GET', reqPath, opts);

/** Seed an active ad (approve runs the real moderation transition). */
function seedActiveAd(data) {
  const created = ads.createAd({
    category: 'for-sale',
    country: 'au',
    state: 'vic',
    contact_name: 'Seed Poster',
    ...data,
    status: 'pending',
  });
  ads.approveAd(created.id);
  return created;
}

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The full <url> entry for one loc, or null when it is not listed. */
function entryFor(xml, loc) {
  const re = new RegExp(`<loc>${escapeRe(loc)}</loc>[\\s\\S]*?</url>`);
  const m = xml.match(re);
  return m ? m[0] : null;
}

// --- Seed two active ads in different Victorian towns -----------------------
// Melbourne's real last change is set to an old fixed date so a test can prove
// the sitemap uses the page's own date and not "today" for everything.
const melb = seedActiveAd({
  public_id: 'mElB0001',
  slug: 'vintage-bicycle-melbourne',
  title: 'Vintage bicycle',
  description: 'A classic steel bicycle in good working order.',
  city: 'melbourne',
  city_name: 'Melbourne',
  contact_email: 'melb@example.com',
});
seedActiveAd({
  public_id: 'gEeL0002',
  slug: 'garden-tools-geelong',
  title: 'Garden tools',
  description: 'A tidy set of used garden tools.',
  city: 'geelong',
  city_name: 'Geelong',
  contact_email: 'geel@example.com',
});

db.prepare('UPDATE ads SET updated_at = ? WHERE id = ?').run('2021-05-04 10:00:00', melb.id);

const SITE = 'https://au.listnear.app';

test('AI-search discoverability', async (t) => {
  await t.test('sitemap carries each page\'s real last-changed date, not today', async () => {
    const { status, body } = await get('/sitemap.xml');
    assert.equal(status, 200);

    // The location hub and its category page carry the ad's own change date.
    const locEntry = entryFor(body, `${SITE}/au/vic/melbourne/`);
    assert.ok(locEntry, 'melbourne hub should be listed');
    assert.match(locEntry, /<lastmod>2021-05-04<\/lastmod>/);

    const catEntry = entryFor(body, `${SITE}/au/vic/melbourne/for-sale/`);
    assert.ok(catEntry, 'melbourne for-sale page should be listed');
    assert.match(catEntry, /<lastmod>2021-05-04<\/lastmod>/);

    // The freshly approved town keeps its own (recent) date - so dates are
    // per-page, never one blanket value.
    const geelEntry = entryFor(body, `${SITE}/au/vic/geelong/`);
    assert.ok(geelEntry, 'geelong hub should be listed');
    assert.match(geelEntry, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
    assert.doesNotMatch(geelEntry, /<lastmod>2021-05-04<\/lastmod>/);
  });

  await t.test('ad-detail URLs live in a capped child sitemap the index references', async () => {
    const sitemap = await get('/sitemap.xml');
    // The core sitemap never lists individual ads.
    assert.doesNotMatch(sitemap.body, /\/ad\//);

    const child = await get('/sitemap-ads.xml');
    assert.equal(child.status, 200);
    const adEntry = entryFor(child.body, `${SITE}/ad/mElB0001/vintage-bicycle-melbourne`);
    assert.ok(adEntry, 'the ad detail belongs in the child sitemap');
    assert.match(adEntry, /<lastmod>2021-05-04<\/lastmod>/);

    const index = await get('/sitemap-index.xml');
    assert.equal(index.status, 200);
    assert.match(index.body, /<loc>https:\/\/au\.listnear\.app\/sitemap\.xml<\/loc>/);
    assert.match(index.body, /<loc>https:\/\/au\.listnear\.app\/sitemap-ads\.xml<\/loc>/);
  });

  await t.test('robots.txt allows AI crawlers but keeps them out of private and filter URLs', async () => {
    const { status, headers, body } = await get('/robots.txt');
    assert.equal(status, 200);
    assert.match(headers['content-type'], /text\/plain/);
    assert.match(body, /^User-agent: \*$/m);
    // The AI crawlers the brief names are welcome on public pages.
    assert.match(body, /^User-agent: GPTBot$/m);
    assert.match(body, /^User-agent: OAI-SearchBot$/m);
    assert.match(body, /^User-agent: ClaudeBot$/m);
    assert.match(body, /^User-agent: PerplexityBot$/m);
    assert.match(body, /^User-agent: Applebot$/m);
    // ...but are kept out of the private pages, search, API and filter/sort.
    assert.match(body, /^Disallow: \/search$/m);
    assert.match(body, /^Disallow: \/api\/$/m);
    assert.ok(body.includes('Disallow: /*?sort='), 'sort parameter is disallowed');
    assert.ok(body.includes('Disallow: /*?q='), 'search parameter is disallowed');
    assert.ok(body.includes('Disallow: /*?page='), 'page parameter is disallowed');
    assert.match(body, /^Disallow: \/admin$/m);
    assert.match(body, /Sitemap: https:\/\/au\.listnear\.app\/sitemap-index\.xml/);
  });

  await t.test('/llms.txt is plain text with a real name, summary and key-page links', async () => {
    const { status, headers, body } = await get('/llms.txt');
    assert.equal(status, 200);
    assert.match(headers['content-type'], /text\/plain/);
    assert.match(body, /^# ListNear Australia$/m);
    assert.match(body, /^> .+/m);
    assert.match(body, /^## Key pages$/m);
    assert.match(body, /- \[Home\]\(https:\/\/au\.listnear\.app\/\)/);
    assert.match(body, /- \[Browse all categories and locations\]\(https:\/\/au\.listnear\.app\/browse\/\)/);
    assert.match(body, /- \[Frequently asked questions\]\(https:\/\/au\.listnear\.app\/faq\/\)/);
    assert.match(body, /- \[Post a free ad\]\(https:\/\/au\.listnear\.app\/post\/\)/);
  });
});

test('"At a glance" blocks', async (t) => {
  await t.test('home shows true counts and three related-question links', async () => {
    const { status, body } = await get('/');
    assert.equal(status, 200);
    assert.match(body, /class="section glance"/);
    assert.match(body, /At a glance/);
    assert.match(body, /2 listings in Australia/);
    assert.match(body, /Listings in 2 towns and cities/);
    assert.match(body, /1 category with listings/);

    const questions = body.match(/class="glance-questions"[\s\S]*?<\/ul>/);
    assert.ok(questions, 'the related-questions list should render');
    assert.equal((questions[0].match(/<li><a /g) || []).length, 3);
    assert.match(questions[0], /href="\/faq\/"/);
    assert.match(questions[0], /href="\/safety\/"/);
  });

  await t.test('a town hub shows its own true count and three question links', async () => {
    const { status, body } = await get('/au/vic/melbourne/');
    assert.equal(status, 200);
    assert.match(body, /class="section glance"/);
    assert.match(body, /1 listing in Melbourne/);
    assert.match(body, /1 category with listings/);

    const questions = body.match(/class="glance-questions"[\s\S]*?<\/ul>/);
    assert.ok(questions, 'the related-questions list should render');
    assert.equal((questions[0].match(/<li><a /g) || []).length, 3);
  });

  await t.test('a place with no ads shows no glance facts (nothing is invented)', async () => {
    const { status, body } = await get('/au/vic/ballarat/');
    assert.equal(status, 200);
    assert.doesNotMatch(body, /class="section glance"/);
  });
});

test('IndexNow notifier', async (t) => {
  await t.test('is a no-op without a key', () => {
    delete process.env.INDEXNOW_KEY;
    indexnow._reset();
    assert.equal(config.indexnow.key, '');
    indexnow.submit('https://au.listnear.app/ad/x/y');
    assert.equal(indexnow._pending(), 0, 'nothing is queued without a key');
  });

  await t.test('batches, dedupes and posts the documented body (network stubbed)', async () => {
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true };
    };
    process.env.INDEXNOW_KEY = 'testkey123';
    try {
      indexnow._reset();
      indexnow.submit(['https://au.listnear.app/ad/a/one', 'https://au.listnear.app/ad/b/two']);
      indexnow.submit('https://au.listnear.app/ad/a/one'); // duplicate: ignored
      assert.equal(indexnow._pending(), 2);

      // Let the scheduled flush run once.
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(calls.length, 1, 'one batch, one call');
      assert.equal(calls[0].url, 'https://api.indexnow.org/indexnow');
      const body = JSON.parse(calls[0].init.body);
      assert.equal(body.host, 'au.listnear.app');
      assert.equal(body.key, 'testkey123');
      assert.equal(body.keyLocation, 'https://au.listnear.app/testkey123.txt');
      assert.deepEqual(body.urlList, [
        'https://au.listnear.app/ad/a/one',
        'https://au.listnear.app/ad/b/two',
      ]);
      assert.equal(indexnow._pending(), 0, 'the queue drains after sending');
    } finally {
      indexnow._reset();
      delete process.env.INDEXNOW_KEY;
      global.fetch = realFetch;
    }
  });
});
