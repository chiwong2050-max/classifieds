'use strict';

const config = require('../config');
const ads = require('../db/ads');
const areas = require('../config/areas');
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

/**
 * Build the per-state area child sitemaps for one country. Only rich, enabled
 * areas are included (the same terms as `/sitemap.xml`), and a state with more
 * than `SITEMAP_URL_LIMIT` areas is split into numbered chunks.
 * @returns {Array<{name:string, loc:string, lastmod:string|null, areas:object[]}>}
 */
function areaChildSitemaps(country) {
  const out = [];
  if (!config.areaPages.indexing) return out;

  const byState = new Map();
  for (const area of areas.listAreas(country)) {
    const postCount = ads.countByLocation(area.country, area.state, area.slug);
    if (!areas.isRich(area, postCount)) continue;
    const list = byState.get(area.state) || [];
    list.push(area);
    byState.set(area.state, list);
  }

  for (const state of [...byState.keys()].sort()) {
    const list = byState.get(state);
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
  app.get('/robots.txt', (req, res) => {
    const lines = [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /manage/',
      'Disallow: /verify/',
      'Disallow: /search',
      'Disallow: /post/',
      '',
      `Sitemap: ${config.site.url}/sitemap-index.xml`,
      '',
    ];
    res.type('text/plain').send(lines.join('\n'));
  });

  // --- sitemap.xml ---------------------------------------------------------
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

    // Location + category pages that currently have active ads.
    const seen = new Set();
    for (const row of ads.distinctActiveCategoryLocations()) {
      const base = `/${row.country}/${row.state}/${row.city}/`;
      const loc = `${config.site.url}${base}`;
      if (!seen.has(loc)) {
        seen.add(loc);
        urls.push({ loc, changefreq: 'daily', priority: '0.7' });
      }
      const catLoc = `${config.site.url}${base}${row.category}/`;
      if (!seen.has(catLoc)) {
        seen.add(catLoc);
        urls.push({ loc: catLoc, changefreq: 'daily', priority: '0.6' });
      }
    }

    // Area pages. Listed only when the indexing kill-switch is on AND the page
    // is rich (a Wikipedia intro plus two real sections, or a real post).
    // `listAreas` also honours the AREA_PAGES_ENABLED rollout allow-list, so a
    // disabled country/state can never be listed here.
    if (config.areaPages.indexing) {
      for (const area of areas.listAreas(config.site.country)) {
        const postCount = ads.countByLocation(area.country, area.state, area.slug);
        if (!areas.isRich(area, postCount)) continue;
        const loc = `${config.site.url}/${area.country}/${area.state}/${area.slug}/`;
        if (seen.has(loc)) continue;
        seen.add(loc);
        urls.push({ loc, changefreq: 'weekly', priority: '0.6' });
      }
    }

    // Live ad detail pages.
    for (const ad of ads.allActiveForSitemap()) {
      urls.push({
        loc: `${config.site.url}${adUrl(ad)}`,
        lastmod: toLastmod(ad.updated_at || ad.published_at),
        changefreq: 'weekly',
        priority: '0.6',
      });
    }

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map(urlEntry),
      '</urlset>',
      '',
    ].join('\n');

    res.type('application/xml').send(xml);
  });

  // --- sitemap-index.xml ---------------------------------------------------
  // The index robots.txt points at. It references the core sitemap plus one
  // child sitemap per state (only while area indexing is enabled and a state
  // has indexable areas), so each country/state file stays under the URL cap.
  app.get('/sitemap-index.xml', (req, res) => {
    const entries = [{ loc: `${config.site.url}/sitemap.xml` }];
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
