'use strict';

/**
 * Wrong-host country redirects (JOB 1).
 *
 * Each country's pages live only on that country's host. A country path that
 * arrives on the wrong host must answer a single 301 to the same path on the
 * correct host - never a dead 404, never a redirect chain. These run real HTTP
 * against a throwaway database (no network, no real data).
 *
 * Run with: `npm test` (node --test).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-wrong-host-'));

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.resolve(__dirname, 'fixtures/areas');
process.env.SESSION_SECRET = 'test-secret';
delete process.env.LISTNEAR_ENABLED_COUNTRIES;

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

/** GET a path as if it arrived on `host`; do not follow redirects. */
function get(host, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        method: 'GET',
        path: reqPath,
        setHost: false,
        headers: { Host: host },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/** Assert a one-hop redirect (the target host must not redirect again). */
async function assertOneHop(host, reqPath, expectedLocation, targetHost) {
  const first = await get(host, reqPath);
  assert.equal(first.status, 301, `${host}${reqPath} should 301`);
  assert.equal(first.location, expectedLocation);
  // Follow the 301 to the canonical host and confirm it does not redirect again.
  const targetPath = new URL(first.location).pathname;
  const second = await get(targetHost, targetPath);
  assert.notEqual(second.status, 301, `${targetHost}${targetPath} must not redirect again (no chain)`);
}

test('wrong-host country redirects', async (t) => {
  const APEX = 'listnear.app';
  const AU = 'au.listnear.app';

  await t.test('AU paths on the apex 301 to the AU host (one hop, clean path)', async () => {
    await assertOneHop(APEX, '/au/vic/bruthen/', `https://${AU}/au/vic/bruthen/`, AU);
    await assertOneHop(APEX, '/au/vic/blind-bight/', `https://${AU}/au/vic/blind-bight/`, AU);
    await assertOneHop(APEX, '/au/tas/launceston/jobs/', `https://${AU}/au/tas/launceston/jobs/`, AU);
    await assertOneHop(APEX, '/au/vic/', `https://${AU}/au/vic/`, AU);
  });

  await t.test('bare /au and /au/ land on the AU home page', async () => {
    const a = await get(APEX, '/au');
    assert.equal(a.status, 301);
    assert.equal(a.location, `https://${AU}/`);
    const b = await get(APEX, '/au/');
    assert.equal(b.status, 301);
    assert.equal(b.location, `https://${AU}/`);
  });

  await t.test('US paths on the AU host 301 to the apex (one hop)', async () => {
    await assertOneHop(AU, '/us/ca/los-angeles/', `https://${APEX}/us/ca/los-angeles/`, APEX);
    const bare = await get(AU, '/us/');
    assert.equal(bare.status, 301);
    assert.equal(bare.location, `https://${APEX}/`);
  });

  await t.test('the right host never redirects its own country path', async () => {
    // AU on the AU host: a real hub renders 200, not a redirect.
    const au = await get(AU, '/au/vic/melbourne/');
    assert.equal(au.status, 200);
    assert.equal(au.location, null);
  });

  await t.test('unknown paths and app routes stay put (404, never a redirect)', async () => {
    // Not a country prefix at all.
    assert.equal((await get(APEX, '/definitely-not-a-page/')).status, 404);
    // `au` followed by more letters is not the country prefix.
    assert.equal((await get(APEX, '/australia/')).status, 404);
    // The ad-detail namespace must never be treated as Andorra (`ad`).
    assert.equal((await get(APEX, '/ad/ABC123/some-slug')).status, 404);
    // A real static route is untouched.
    const faq = await get(APEX, '/faq/');
    assert.equal(faq.status, 200);
    assert.equal(faq.location, null);
  });
});
