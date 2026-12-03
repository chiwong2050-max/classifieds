'use strict';

/**
 * Visitor-feature tests: typo-tolerant search, the pre-listing duplicate hint
 * and the report path staying safe.
 *
 * These run real HTTP against a throwaway database (no network, no real data):
 *   - a one-letter typo ("melborne") still surfaces the closest real place and
 *     says "Showing results for ...", while an exact town search is unchanged
 *     and a nonsense query shows the calm empty state (never a fake ad);
 *   - a likely duplicate is hinted but the submission is still accepted (no
 *     auto-publish, the existing ad is untouched), and a unique ad is not
 *     blocked or hinted;
 *   - a report is stored without changing the reported ad, and a reason-less
 *     report is rejected safely.
 *
 * (Post-form honeypot + field validation are covered in post-flow.test.js.)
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-visitor-'));

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.resolve(__dirname, 'fixtures/areas');
process.env.SESSION_SECRET = 'test-secret';
process.env.MAIL_TRANSPORT = 'console';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.ADS_ENABLED;
delete process.env.TURNSTILE_SITE_KEY;
delete process.env.TURNSTILE_SECRET_KEY;

const db = require('../src/db');
const ads = require('../src/db/ads');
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
  const { host = 'au.listnear.app', form, headers = {} } = opts;
  const payload = form ? new URLSearchParams(form).toString() : null;

  const reqHeaders = { ...headers };
  if (payload) {
    reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    reqHeaders['Content-Length'] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        method,
        path: reqPath,
        setHost: false,
        headers: { Host: host, ...reqHeaders },
      },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { out += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const postForm = (reqPath, fields, opts = {}) => httpRequest('POST', reqPath, { ...opts, form: fields });

function countReports() {
  return db.prepare('SELECT COUNT(*) AS n FROM reports').get().n;
}

/** Seed an active ad directly (approve runs the real moderation transition). */
function seedActiveAd(data) {
  const created = ads.createAd({
    category: 'for-sale',
    state: 'vic',
    country: 'au',
    contact_name: 'Seed Poster',
    ...data,
    status: 'pending',
  });
  ads.approveAd(created.id);
  return created;
}

test('typo-tolerant search', async (t) => {
  seedActiveAd({
    public_id: 'typoAd01',
    slug: 'brass-table-lamp-typo',
    title: 'Brass table lamp',
    description: 'A warm brass table lamp in good working order, collection only.',
    city: 'melbourne',
    city_name: 'Melbourne',
    contact_email: 'lamp@example.com',
  });

  await t.test('an exact town search still finds the ad', async () => {
    const res = await httpRequest('GET', '/search?q=melbourne');
    assert.equal(res.status, 200);
    assert.match(res.body, /Brass table lamp/);
    assert.doesNotMatch(res.body, /Showing results for/);
  });

  await t.test('a one-letter typo finds the closest real place and says so', async () => {
    const res = await httpRequest('GET', '/search?q=melborne');
    assert.equal(res.status, 200);
    assert.match(res.body, /Showing results for/);
    assert.match(res.body, /Melbourne/);
    assert.match(res.body, /Brass table lamp/);
  });

  await t.test('a query with no close place shows the calm empty state, not a fake ad', async () => {
    const res = await httpRequest('GET', '/search?q=zzzzzzzzzz');
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.body, /Showing results for/);
    assert.match(res.body, /Be the first to post/);
  });
});

test('duplicate check before a new listing', async (t) => {
  seedActiveAd({
    public_id: 'dupSeed1',
    slug: 'covered-box-trailer-geelong',
    title: 'Covered box trailer for sale',
    description: 'A tidy covered box trailer, registered and ready to tow away.',
    category: 'vehicles',
    city: 'geelong',
    city_name: 'Geelong',
    contact_email: 'trailer@example.com',
  });

  await t.test('a likely duplicate is hinted, yet the new ad is still accepted (never blocked)', async () => {
    const res = await postForm('/post/', {
      category: 'vehicles',
      title: 'Covered box trailer for sale',
      description: 'A tidy covered box trailer, registered and ready to tow away.',
      country: 'au',
      state: 'vic',
      city: 'geelong',
      price_type: 'fixed',
      price: '900',
      contact_name: 'Someone Else',
      contact_email: 'dupnew@example.com',
      agree: 'yes',
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /This may already be listed/);
    assert.match(res.body, /Covered box trailer for sale/);

    // A genuinely submitted ad is allowed through: a verification token exists
    // and the ad is only pending (nothing is auto-published).
    const pending = ads.latestPendingVerificationToken('dupnew@example.com');
    assert.ok(pending, 'the new submission is not blocked');
    assert.equal(pending.payload.ad.status, 'pending');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ads WHERE contact_email = 'dupnew@example.com'").get().n, 0);
  });

  await t.test('the existing ad is not changed by the check', async () => {
    const existing = ads.getByPublicId('dupSeed1');
    assert.ok(existing);
    assert.equal(existing.status, 'active');
    assert.equal(existing.title, 'Covered box trailer for sale');
  });

  await t.test('a genuinely unique ad is neither blocked nor hinted', async () => {
    const res = await postForm('/post/', {
      category: 'for-sale',
      title: 'Handmade ceramic mug set',
      description: 'A set of four handmade ceramic mugs, never used and boxed.',
      country: 'au',
      state: 'vic',
      city: 'geelong',
      price_type: 'fixed',
      price: '40',
      contact_name: 'Mug Maker',
      contact_email: 'unique@example.com',
      agree: 'yes',
    });
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.body, /This may already be listed/);
    assert.ok(ads.latestPendingVerificationToken('unique@example.com'));
  });
});

test('report path stays safe', async (t) => {
  const created = seedActiveAd({
    public_id: 'reportAd1',
    slug: 'garden-tools-report',
    title: 'Garden tool bundle',
    description: 'A bundle of garden tools, well used but still working fine.',
    city: 'bendigo',
    city_name: 'Bendigo',
    contact_email: 'garden@example.com',
  });

  await t.test('a report is stored without changing the ad', async () => {
    const before = countReports();
    const res = await httpRequest('POST', `/ad/${created.public_id}/report`, {
      form: { reason: 'duplicate', message: 'Looks the same as another ad.' },
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /report=ok/);
    assert.equal(countReports(), before + 1);

    const ad = ads.getByPublicId(created.public_id);
    assert.ok(ad, 'the reported ad still exists');
    assert.equal(ad.status, 'active');
    assert.equal(ad.title, 'Garden tool bundle');
  });

  await t.test('a report with no reason is rejected safely and stores nothing', async () => {
    const before = countReports();
    const res = await httpRequest('POST', `/ad/${created.public_id}/report`, { form: { reason: '' } });
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /report=error/);
    assert.equal(countReports(), before);
    assert.equal(ads.getByPublicId(created.public_id).status, 'active');
  });
});
