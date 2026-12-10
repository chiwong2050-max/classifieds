'use strict';

const config = require('../config');
const ads = require('../db/ads');
const sitemapCache = require('../utils/sitemapCache');
const { urlsetXml } = require('../utils/sitemapXml');

function toLastmod(sqliteDate) {
  if (!sqliteDate) return null;
  return `${sqliteDate.slice(0, 10)}`;
}

/** Keep the newest (max) date seen for a key. Never invents a date. */
function bumpMax(map, key, value) {
  if (!map.has(key)) {
    map.set(key, value || null);
    return;
  }
  const prev = map.get(key);
  if (value && (!prev || value > prev)) map.set(key, value);
}

module.exports = function seoRoutes(app) {
  // Load any saved sitemap copies from disk, then rebuild every enabled country
  // in the background now and every few minutes, so a crawler request is always
  // answered from the last good copy instead of re-scanning the area tree (see
  // utils/sitemapCache.js).
  sitemapCache.start();

  // --- robots.txt ----------------------------------------------------------
  // Everything public stays open, including the AI crawlers the brief names.
  // The private pages, the search page, the API and every filter/sort/page
  // parameter are kept out of the crawl so nobody wastes hits on thin or
  // duplicate URLs. One shared ruleset is repeated for each named AI bot.
  const PRIVATE_RULES = [
    'Disallow: /admin',
    'Disallow: /manage/',
    'Disallow: /verify/',
    'Disallow: /post/',
    'Disallow: /my-list/',
    'Disallow: /search',
    'Disallow: /api/',
    'Disallow: /*?sort=',
    'Disallow: /*?q=',
    'Disallow: /*?page=',
    'Disallow: /*?tq=',
    'Disallow: /*?letter=',
    'Disallow: /*?hp=',
    'Disallow: /*?priceMin=',
    'Disallow: /*?priceMax=',
    'Disallow: /*?ids=',
  ];
  const AI_CRAWLERS = [
    'GPTBot',
    'OAI-SearchBot',
    'ChatGPT-User',
    'ClaudeBot',
    'Claude-Web',
    'anthropic-ai',
    'PerplexityBot',
    'Applebot',
    'Applebot-Extended',
    'Google-Extended',
    'CCBot',
    'Amazonbot',
    'Bytespider',
    'PetalBot',
  ];

  app.get('/robots.txt', (req, res) => {
    const lines = ['User-agent: *', 'Allow: /', ...PRIVATE_RULES, ''];
    // AI crawlers share one block: welcome on public pages, out of the same
    // private, search, filter and sort URLs as everyone else.
    for (const ua of AI_CRAWLERS) lines.push(`User-agent: ${ua}`);
    lines.push('Allow: /', ...PRIVATE_RULES, '');
    lines.push(`Sitemap: ${config.site.url}/sitemap-index.xml`, '');
    res.type('text/plain').send(lines.join('\n'));
  });

  // --- sitemap.xml ---------------------------------------------------------
  // The country-level core: home, browse, the static pages, the machine-readable
  // summary and each location/category hub that currently has active ads. Live
  // ad-detail URLs and the indexable areas live in their own capped child
  // sitemaps (referenced by /sitemap-index.xml), so this file stays small. Every
  // entry carries the real last-changed date we know for it - never "today".
  app.get('/sitemap.xml', (req, res) => {
    const urls = [];

    // Core pages.
    urls.push({ loc: `${config.site.url}/`, changefreq: 'daily', priority: '1.0' });
    urls.push({ loc: `${config.site.url}/browse/`, changefreq: 'daily', priority: '0.8' });
    for (const p of ['/about/', '/contact/', '/privacy/', '/terms/', '/safety/', '/faq/']) {
      urls.push({ loc: `${config.site.url}${p}`, changefreq: 'monthly', priority: '0.3' });
    }
    // Machine-readable summary for AI crawlers (plain text, public).
    urls.push({ loc: `${config.site.url}/llms.txt`, changefreq: 'monthly', priority: '0.2' });

    // Location + category pages that currently have active ads. The lastmod is
    // the newest real change among the ads on that page (MAX(updated_at,
    // published_at)), so a page's lastmod tracks its actual content.
    const seen = new Set();
    const locLast = new Map();
    const catLast = new Map();
    for (const row of ads.distinctActiveCategoryLocations()) {
      const base = `/${row.country}/${row.state}/${row.city}/`;
      const last = toLastmod(row.lastmod);
      bumpMax(locLast, `${config.site.url}${base}`, last);
      bumpMax(catLast, `${config.site.url}${base}${row.category}/`, last);
    }
    for (const [loc, lastmod] of locLast) {
      if (seen.has(loc)) continue;
      seen.add(loc);
      urls.push({ loc, lastmod, changefreq: 'daily', priority: '0.7' });
    }
    for (const [catLoc, lastmod] of catLast) {
      if (seen.has(catLoc)) continue;
      seen.add(catLoc);
      urls.push({ loc: catLoc, lastmod, changefreq: 'daily', priority: '0.6' });
    }

    res.type('application/xml').send(urlsetXml(urls));
  });

  // A brand new install with no saved copy yet has nothing to serve; answer a
  // quick 503 (never hang) so the crawler comes back shortly.
  const building = (res) =>
    res.status(503).set('Retry-After', '120').type('text/plain').send('Sitemap is building; try again shortly.');

  // --- sitemap-index.xml ---------------------------------------------------
  // The index robots.txt points at: the core sitemap, the capped ad-detail
  // sitemaps and one child sitemap per state with indexable areas. Served from
  // the in-memory (or on-disk) cache so a crawler never waits while the area
  // tree is walked. Null means no copy exists yet at all.
  app.get('/sitemap-index.xml', (req, res) => {
    const xml = sitemapCache.indexXml(config.site);
    if (!xml) return building(res);
    res.type('application/xml').send(xml);
  });

  // --- capped ad-detail child sitemaps -------------------------------------
  // /sitemap-ads.xml (and -2, -3, ... when the ad count exceeds the cap). Built
  // fresh from the live database each request, so a new ad appears at once.
  app.get(/^\/sitemap-ads(?:-(\d+))?\.xml$/, (req, res, next) => {
    const n = req.params[0] ? parseInt(req.params[0], 10) : 1;
    const name = n === 1 ? 'sitemap-ads.xml' : `sitemap-ads-${n}.xml`;
    const xml = sitemapCache.childXml(config.site, name);
    if (!xml) return next();
    res.type('application/xml').send(xml);
  });

  // --- per state area sitemap ----------------------------------------------
  // /sitemap-<cc>-<state>.xml (and -2, -3, ... when a state exceeds the cap).
  // Only this market's own country is served, so one country can never list
  // another's areas. A state with no indexable areas is simply unknown (next);
  // no area copy yet means the whole market is still building (503).
  app.get(/^\/sitemap-([a-z]{2})-([a-z0-9]{1,6})(?:-(\d+))?\.xml$/, (req, res, next) => {
    const cc = req.params[0];
    if (cc !== String(config.site.country).toLowerCase()) return next();
    if (!sitemapCache.areaReady(config.site)) return building(res);
    const state = req.params[1];
    const n = req.params[2] ? parseInt(req.params[2], 10) : 1;
    const name = n === 1 ? `sitemap-${cc}-${state}.xml` : `sitemap-${cc}-${state}-${n}.xml`;
    const xml = sitemapCache.childXml(config.site, name);
    if (!xml) return next();
    res.type('application/xml').send(xml);
  });
};
