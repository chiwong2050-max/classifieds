'use strict';

/**
 * The /privacy page must be AdSense-ready on BOTH markets (US apex and the AU
 * subdomain). The audit flagged the page for having no advertising section, so
 * this locks in the required wording and links:
 *   - a clearly headed "Advertising and cookies" section;
 *   - the Google AdSense, ads-settings, aboutads and network-advertising
 *     opt-out links and "How Google uses information..." page;
 *   - the EEA / UK / Switzerland consent wording;
 *   - a contact line with the market's support address.
 *
 * It also proves the text is in the server-rendered HTML, so a crawler that
 * never runs JavaScript still sees the whole page.
 *
 * Everything runs against a throwaway database; no test touches real data.
 *
 * Run with: `npm test` (node --test).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-privacy-'));

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.join(TMP, 'areas');
process.env.SESSION_SECRET = 'test-secret';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.ADS_ENABLED;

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

function get(reqPath, host) {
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
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const REQUIRED = [
  'Advertising and cookies',
  'AdSense',
  'adssettings.google.com',
  'aboutads.info',
  'optout.networkadvertising.org',
  'policies.google.com/technologies/partner-sites',
  'EEA',
  'Switzerland',
  'support@listnear.app',
];

test('the advertising section renders on both markets', async (t) => {
  for (const host of ['listnear.app', 'au.listnear.app']) {
    await t.test(`/privacy/ on ${host} carries the AdSense wording`, async () => {
      const res = await get('/privacy/', host);
      assert.equal(res.status, 200, `${host} serves the privacy page`);
      // Server-rendered HTML only: everything a crawler needs is already here.
      for (const needle of REQUIRED) {
        assert.ok(res.body.includes(needle), `${host} privacy page should mention "${needle}"`);
      }
    });
  }
});
