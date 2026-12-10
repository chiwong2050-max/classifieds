'use strict';

const config = require('../config');
const ads = require('../db/ads');
const areas = require('../config/areas');
const areaIndex = require('../utils/areaIndex');
const { adUrl } = require('../utils/urls');

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function urlEntry({ loc, lastmod, changefreq, priority }) {
  const parts = [`<loc>${escapeXml(loc)}</loc>`];
  if (lastmod) parts.push(`<lastmod>${escapeXml(lastmod)}</lastmod>`);
  if (changefreq) parts.push(`<changefreq>${changefreq}</changefreq>`);
  if (priority) parts.push(`<priority>${priority}</priority>`);
  return `  <url>\n    ${parts.join('\n    ')}\n  </url>`;
}

function toLastmod(sqliteDate) {
  if (!sqliteDate) return null;
  return `${sqliteDate.slice(0, 10)}`;
}

// Max URLs per child sitemap (the sitemap protocol limit is 50,000; we cap well
// below it so each country/state file stays small and quick to serve).
const SITEMAP_URL_LIMIT = 10000;

/** Last real change for an area, used as its sitemap lastmod. */
function areaLastmod(area) {
  const stamp = area.updated || area.lastChecked;
  return stamp ? String(stamp).slice(0, 10) : null;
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

/**
 * Split the live ad-detail URLs into child sitemaps, each capped at
 * SITEMAP_URL_LIMIT, so no single file can ever approach the 50,000-URL limit.
 * The per-file lastmod is the newest real change inside that chunk.
 * @returns {Array<{name:string, loc:string, lastmod:string|null, ads:object[]}>}
 */
function adChildSitemaps() {
  const list = ads.allActiveForSitemap();
  const out = [];
  for (let i = 0; i < list.length; i += SITEMAP_URL_LIMIT) {
    const chunk = list.slice(i, i + SITEMAP_URL_LIMIT);
    const n = i / SITEMAP_URL_LIMIT + 1;
    const name = n === 1 ? 'sitemap-ads.xml' : `sitemap-ads-${n}.xml`;
    const lastmod = chunk.map((ad) => toLastmod(ad.updated_at || ad.published_at)).filter(Boolean).sort().pop() || null;
    out.push({ name, loc: `${config.site.url}/${name}`, lastmod, ads: chunk });
  }
  return out;
}

/**
 * Build the per-state area child sitemaps for one country. Only indexable
 * areas are included - the SAME rule the area page and the tests use
 * (config/areas.isIndexable, measured by utils/areaIndex). A state with more
 * than `SITEMAP_URL_LIMIT` areas is split into numbered chunks, and inside each
 * state the towns with live ads and the biggest populations come first so
 * Google meets the most useful pages in the first file.
 * @returns {Array<{name:string, loc:string, lastmod:string|null, areas:object[]}>}
 */
function areaChildSitemaps(country) {
  const out = [];
  if (!config.areaPages.indexing) return out;

  const ctx = areaIndex.buildContext(country);
  const byState = new Map();
  for (const area of areas.listAreas(country)) {
    if (!areaIndex.indexable(area, ctx)) continue;
    const list = byState.get(area.state) || [];
    list.push(area);
    byState.set(area.state, list);
  }

  const populationOf = (area) => {
    const entry = ctx.indexFor(area.state).find((e) => e.slug === area.slug);
    return entry && Number.isFinite(entry.population) ? entry.population : 0;
  };

  for (const state of [...byState.keys()].sort()) {
    const list = byState.get(state).sort(
      (a, b) =>
        ctx.adsFor(b.state, b.slug) - ctx.adsFor(a.state, a.slug) ||
        populationOf(b) - populationOf(a) ||
        a.name.localeCompare(b.name)
    );
    for (let i = 0; i < list.length; i += SITEMAP_URL_LIMIT) {
      const chunk = list.slice(i, i + SITEMAP_URL_LIMIT);
      const n = i / SITEMAP_URL_LIMIT + 1;
      const name = n === 1 ? `sitemap-${country}-${state}.xml` : `sitemap-${country}-${state}-${n}.xml`;
      const lastmod = chunk.map(areaLastmod).filter(Boolean).sort().pop() || null;
      out.push({ name, loc: `${config.site.url}/${name}`, lastmod, areas: chunk });
    }
  }
  return out;
}

function sitemapIndexEntry({ loc, lastmod }) {
  const parts = [`<loc>${escapeXml(loc)}</loc>`];
  if (lastmod) parts.push(`<lastmod>${escapeXml(lastmod)}</lastmod>`);
  return `  <sitemap>\n    ${parts.join('\n    ')}\n  </sitemap>`;
}

function urlsetXml(urls) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(urlEntry),
    '</urlset>',
    '',
  ].join('\n');
}

module.exports = function seoRoutes(app) {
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
  // The core pages: home, browse, the static pages, the machine-readable
  // summary, and every indexable location/category/area hub. Live ad-detail
  // URLs live in their own capped child sitemaps (see adChildSitemaps) so this
  // file never grows past the URL limit. Every entry carries the real
  // last-changed date we know for it - never a blanket "today".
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

    // Area pages. Listed only when the indexing kill-switch is on AND the area
    // passes THE indexability rule (config/areas.isIndexable, measured by
    // utils/areaIndex). `listAreas` also honours the AREA_PAGES_ENABLED rollout
    // allow-list, so a disabled country/state can never be listed here.
    if (config.areaPages.indexing) {
      const ctx = areaIndex.buildContext(config.site.country);
      for (const area of areas.listAreas(config.site.country)) {
        if (!areaIndex.indexable(area, ctx)) continue;
        const loc = `${config.site.url}/${area.country}/${area.state}/${area.slug}/`;
        if (seen.has(loc)) continue;
        seen.add(loc);
        urls.push({ loc, lastmod: areaLastmod(area), changefreq: 'weekly', priority: '0.6' });
      }
    }

    res.type('application/xml').send(urlsetXml(urls));
  });

  // --- sitemap-index.xml ---------------------------------------------------
  // The index robots.txt points at. It references the core sitemap, the capped
  // ad-detail sitemaps, and one child sitemap per state (only while area
  // indexing is enabled and a state has indexable areas), so each file stays
  // well under the URL cap.
  app.get('/sitemap-index.xml', (req, res) => {
    const entries = [{ loc: `${config.site.url}/sitemap.xml` }];
    for (const child of adChildSitemaps()) {
      entries.push({ loc: child.loc, lastmod: child.lastmod });
    }
    for (const child of areaChildSitemaps(config.site.country)) {
      entries.push({ loc: child.loc, lastmod: child.lastmod });
    }
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...entries.map(sitemapIndexEntry),
      '</sitemapindex>',
      '',
    ].join('\n');
    res.type('application/xml').send(xml);
  });

  // --- capped ad-detail child sitemaps -------------------------------------
  // /sitemap-ads.xml (and -2, -3, ... when the ad count exceeds the cap).
  app.get(/^\/sitemap-ads(?:-(\d+))?\.xml$/, (req, res, next) => {
    const n = req.params[0] ? parseInt(req.params[0], 10) : 1;
    const name = n === 1 ? 'sitemap-ads.xml' : `sitemap-ads-${n}.xml`;
    const child = adChildSitemaps().find((c) => c.name === name);
    if (!child) return next();
    const urls = child.ads.map((ad) => ({
      loc: `${config.site.url}${adUrl(ad)}`,
      lastmod: toLastmod(ad.updated_at || ad.published_at),
      changefreq: 'weekly',
      priority: '0.6',
    }));
    res.type('application/xml').send(urlsetXml(urls));
  });

  // --- per state area sitemap ----------------------------------------------
  // /sitemap-<cc>-<state>.xml (and -2, -3, ... when a state exceeds the cap).
  // Only this market's own country is served, so one country can never list
  // another's areas.
  app.get(/^\/sitemap-([a-z]{2})-([a-z0-9]{1,6})(?:-(\d+))?\.xml$/, (req, res, next) => {
    const cc = req.params[0];
    const state = req.params[1];
    const n = req.params[2] ? parseInt(req.params[2], 10) : 1;
    if (cc !== String(config.site.country).toLowerCase()) return next();
    const name = n === 1 ? `sitemap-${cc}-${state}.xml` : `sitemap-${cc}-${state}-${n}.xml`;
    const child = areaChildSitemaps(cc).find((c) => c.name === name);
    if (!child) return next();
    const urls = child.areas.map((area) => ({
      loc: `${config.site.url}/${area.country}/${area.state}/${area.slug}/`,
      lastmod: areaLastmod(area),
      changefreq: 'weekly',
      priority: '0.6',
    }));
    res.type('application/xml').send(urlsetXml(urls));
  });
};
