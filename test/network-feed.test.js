'use strict';

/**
 * Footer sister-app strip driven by the cross-app funnel feed
 * (https://tezza.dev/network.json).
 *
 * Covers the feed module itself (loading the saved copy, normalisation, the
 * five-link cap, the never-link-yourself rule, blocked hosts, the
 * utm_source hrefs, graceful refresh failure) and the rendered footer
 * through the real app: the locals middleware plus the real footer partial,
 * with the static list as the fallback while no feed copy exists.
 *
 * The whole file runs offline - no TCP, no network. The feed fixture is a
 * saved copy on disk (the same path a restart loads, see start()), and the
 * unreachable feed URL exercises the failure path only. Everything runs
 * against a throwaway database; no test touches real data.
 *
 * Run with: `npm test` (node --test).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-network-feed-'));

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.join(TMP, 'areas');
process.env.SESSION_SECRET = 'test-secret';
// The saved copy is always fresh, so no refresh is attempted; the URL only
// matters for the failure-path test and points somewhere unreachable.
process.env.NETWORK_FEED_URL = 'http://127.0.0.1:9/network.json';
process.env.NETWORK_FEED_CACHE = path.join(TMP, 'saved-feed.json');

const networkFeed = require('../src/services/networkFeed');
const { siteFor } = require('../src/config/market');
const context = require('../src/config/context');
const { localsMiddleware } = require('../src/middleware/locals');
const app = require('../src/server');

// Fixture feed, in the raw feed shape (normalisation is exercised on load):
// listnear.app has six usable sisters (the cap is five) plus one entry for
// the site itself, one for its own AU market and one blocked host, all of
// which must be filtered out. au.listnear.app has four.
const FIXTURE = {
  savedAt: Date.now(),
  sites: {
    'listnear.app': {
      sisters: [
        { d: 'dealpass.app', n: 'DealPass', p: 'Free local deals from nearby businesses.', u: 'https://dealpass.app/' },
        { d: 'classifind.online', n: 'ClassiFind', p: 'Free classifieds: jobs, cars, property and more.', u: 'https://classifind.online/' },
        { d: 'localusa.app', n: 'LocalUSA', p: 'Free local guide across the USA.', u: 'https://localusa.app/' },
        { d: 'eatzap.app', n: 'EatZap', p: 'Find food places near you.', u: 'https://eatzap.app/' },
        { d: 'groopza.com', n: 'Groopza', p: 'Plan an outing and vote with friends.', u: 'https://groopza.com/' },
        { d: 'kumbivo.com', n: 'Kumbivo', p: 'Start and find local groups.', u: 'https://kumbivo.com/' },
        { d: 'listnear.app', n: 'ListNear', p: 'The site itself - never linked.', u: 'https://listnear.app/' },
        { d: 'au.listnear.app', n: 'ListNear Australia', p: 'Own sibling market - never linked.', u: 'https://au.listnear.app/' },
        { d: 'localaus.app', n: 'LocalAU', p: 'Blocked host - never linked.', u: 'https://localaus.app/' },
      ],
    },
    'au.listnear.app': {
      sisters: [
        { d: 'classifind.online', n: 'ClassiFind', p: 'Free classifieds: jobs, cars, property and more.', u: 'https://classifind.online/' },
        { d: 'dealpass.app', n: 'DealPass', p: 'Free local deals from nearby businesses.', u: 'https://dealpass.app/' },
        { d: 'australiaweb.net', n: 'AustraliaWeb', p: 'Australia visitor guide.', u: 'https://australiaweb.net/' },
        { d: 'aussiesearch.app', n: 'Aussie Search', p: 'Search Australian businesses.', u: 'https://aussiesearch.app/' },
      ],
    },
  },
  aliases: { 'www.listnear.app': 'listnear.app' },
};

/**
 * Render the real footer partial exactly as a request would: run the locals
 * middleware for a market's context, then render the partial with the
 * locals it produced.
 */
function renderFooter(code) {
  return new Promise((resolve, reject) => {
    context.run({ site: siteFor(code) }, () => {
      const req = { path: '/', originalUrl: '/', query: {}, session: {} };
      const res = { locals: {} };
      localsMiddleware(req, res, (err) => {
        if (err) return reject(err);
        app.render('partials/footer', res.locals, (renderErr, html) => {
          if (renderErr) return reject(renderErr);
          resolve({ html, apps: res.locals.otherApps });
        });
      });
    });
  });
}

test('with no feed copy the footer falls back to the static list, capped at five', async () => {
  const { html } = await renderFooter('us');
  assert.ok(html.includes('Our other free apps'), 'the strip heading renders');
  assert.equal((html.match(/footer-links footer-apps/g) || []).length, 1, 'exactly one strip');
  assert.ok(html.includes('dealpass.app?ref=listnear'), 'the static fallback links render');
  const anchors = (html.match(/footer-apps[\s\S]*?<\/ul>/) || [''])[0].match(/<a href=/g) || [];
  assert.equal(anchors.length, 5, 'the fallback list is capped at five links');
});

test('a saved feed copy is loaded and drives the sister list', () => {
  fs.writeFileSync(process.env.NETWORK_FEED_CACHE, JSON.stringify(FIXTURE));
  networkFeed.start();

  const apps = networkFeed.sisterAppsFor(siteFor('us'));
  assert.ok(apps, 'the US host resolves to a feed entry');
  assert.equal(apps.length, 5, 'never more than five links');
  assert.deepEqual(
    apps.map((a) => a.name),
    ['DealPass', 'ClassiFind', 'LocalUSA', 'EatZap', 'Groopza'],
    'the six usable sisters are capped at five, in feed order'
  );
  assert.equal(apps[0].href, 'https://dealpass.app/?utm_source=listnear.app');
  assert.equal(apps[0].desc, 'Free local deals from nearby businesses.');
  for (const app of apps) {
    assert.match(app.href, /^https:\/\/[a-z0-9.-]+\/\?utm_source=listnear\.app$/);
    assert.notEqual(app.href, 'https://listnear.app/?utm_source=listnear.app', 'never links itself');
    assert.notEqual(app.href, 'https://au.listnear.app/?utm_source=listnear.app', 'never links its own market');
    assert.ok(!app.href.includes('localaus.app'), 'never links a blocked host');
  }

  const au = networkFeed.sisterAppsFor(siteFor('au'));
  assert.ok(au, 'the AU host resolves to a feed entry');
  assert.equal(au.length, 4);
  assert.equal(au[0].href, 'https://classifind.online/?utm_source=au.listnear.app');

  // A host with no feed entry yields null, so the caller falls back (never
  // an empty box).
  assert.equal(networkFeed.sisterAppsFor({ url: 'https://example.invalid', alternates: [] }), null);
});

test('the rendered footer shows the feed sisters for the current market', async () => {
  const us = await renderFooter('us');
  assert.equal((us.html.match(/footer-links footer-apps/g) || []).length, 1, 'exactly one strip');
  assert.ok(us.html.includes('https://dealpass.app/?utm_source=listnear.app'));
  assert.ok(us.html.includes('https://classifind.online/?utm_source=listnear.app'));
  assert.ok(us.html.includes('ClassiFind'), 'the feed-provided name renders');
  assert.ok(us.html.includes('Free local guide across the USA.'), 'the feed-provided description renders');
  assert.ok(!us.html.includes('https://listnear.app/?utm_source'), 'never links itself');
  assert.ok(!us.html.includes('https://au.listnear.app/?utm_source'), 'never links its own market');
  assert.ok(!us.html.includes('localaus.app'), 'never links a blocked host');
  assert.ok(!us.html.includes('kumbivo.com'), 'the cap drops the sixth sister');
  assert.ok(!us.html.includes('dealpass.app?ref=listnear'), 'the static fallback is not mixed in');

  const au = await renderFooter('au');
  assert.equal((au.html.match(/footer-links footer-apps/g) || []).length, 1, 'exactly one strip');
  assert.ok(au.html.includes('https://classifind.online/?utm_source=au.listnear.app'));
  assert.ok(au.html.includes('https://aussiesearch.app/?utm_source=au.listnear.app'));
  assert.ok(!au.html.includes('utm_source=listnear.app'), 'the AU market attributes itself, not the apex');
});

test('a failed refresh keeps the last good copy and never throws', async () => {
  const before = networkFeed.sisterAppsFor(siteFor('us'));
  await networkFeed.refresh(); // NETWORK_FEED_URL is unreachable
  assert.deepEqual(networkFeed.sisterAppsFor(siteFor('us')), before, 'the last good copy survives');
});
