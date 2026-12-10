'use strict';

/**
 * Cached sitemap builder.
 *
 * The area tree on disk holds ~150k JSON files, so scanning it (readdir + read
 * + parse) on every sitemap request used tens of seconds of CPU and took the
 * site down. This module splits the work:
 *
 *   - The EXPENSIVE part - walking the area tree and turning it into per-state
 *     child sitemaps - runs at most once per country (at start up and whenever
 *     the area dir or the rollout set changes) and is cached in memory. The
 *     scan yields to the event loop between states so it never blocks a request
 *     for long, and a rebuild serves the last good copy while it runs.
 *   - The CHEAP part - the live ad-detail sitemaps, one small DB query - is
 *     built fresh per request so newly approved ads appear at once.
 *
 * The caches are keyed by country + site URL + indexing switch + rollout set,
 * so toggling a switch rebuilds and any other value is served from memory.
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');
const context = require('../config/context');
const { siteFor } = require('../config/market');
const ads = require('../db/ads');
const areas = require('../config/areas');
const areaIndex = require('./areaIndex');
const { adUrl } = require('./urls');
const { urlsetXml, sitemapIndexXml } = require('./sitemapXml');

// Max URLs per child sitemap (the protocol limit is 50,000; cap well below).
const SITEMAP_URL_LIMIT = 10000;
// How often the cached area sitemaps are rebuilt in the background.
const REBUILD_MS = 10 * 60 * 1000;
// Yield to the event loop once a scan/build slice takes longer than this.
const YIELD_MS = 20;

const SEGMENT = /^[a-z0-9-]+$/;
const yieldNow = () => new Promise((resolve) => setImmediate(resolve));

function toLastmod(sqliteDate) {
  return sqliteDate ? String(sqliteDate).slice(0, 10) : null;
}

/** Last real change for an area, used as its sitemap lastmod. */
function areaLastmod(area) {
  const stamp = area.updated || area.lastChecked;
  return stamp ? String(stamp).slice(0, 10) : null;
}

// --- Per-country area facts (scanned once) ---------------------------------

const factsCache = new Map(); // key -> Promise<Array<fact>>

function factsKey(country) {
  return `${country}|${config.areas.dir}|${config.areaPages.rollout}`;
}

/**
 * Walk one country's area tree and keep a compact fact per area that has a real
 * Wikipedia summary. Only fields the indexability rule and the sitemap ordering
 * need are kept, so the list stays small (no wiki text, no photo blobs).
 * Yields between states and periodically so the scan never blocks for long.
 */
async function scanFacts(country) {
  const cc = String(country || '').toLowerCase();
  const out = [];
  if (!SEGMENT.test(cc)) return out;

  const base = path.join(config.areas.dir, cc);
  let states;
  try {
    states = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return out;
  }

  let lastYield = Date.now();
  for (const state of states) {
    if (!SEGMENT.test(state)) continue;
    const indexEntries = areas.stateIndex(cc, state);
    const populationOf = new Map();
    for (const entry of indexEntries) {
      if (entry && entry.slug) populationOf.set(entry.slug, entry.population);
    }

    let files;
    try {
      files = fs.readdirSync(path.join(base, state));
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith('.json') || file === areas.INDEX_FILE) continue;
      const area = areas.loadArea(cc, state, file.slice(0, -5));
      if (!area || !areas.hasSummary(area)) continue;
      out.push({
        state: area.state || state,
        slug: area.slug,
        name: area.name,
        lastmod: areaLastmod(area),
        population: populationOf.get(area.slug) ?? null,
        businesses: (area.businesses || []).length,
        richNearby: areas.richNearbyTownCount(area, indexEntries),
        // Towns within 15 km, used to sum the live ads that qualify this area.
        near15: areaIndex.citiesWithin15km(area),
      });
      if (Date.now() - lastYield > YIELD_MS) {
        await yieldNow();
        lastYield = Date.now();
      }
    }
    await yieldNow();
    lastYield = Date.now();
  }
  return out;
}

/** The cached facts promise for a country; only scans once per key. */
function factsFor(country) {
  const key = factsKey(country);
  let promise = factsCache.get(key);
  if (!promise) {
    promise = scanFacts(country).catch((err) => {
      factsCache.delete(key);
      throw err;
    });
    factsCache.set(key, promise);
  }
  return promise;
}

// --- The expensive, cached part: indexable areas ---------------------------

const snapshots = new Map(); // key -> { site, ready, building, builtAt }

function snapshotKey(site) {
  return [site.country, site.url, config.areaPages.indexing ? '1' : '0', config.areaPages.rollout].join('|');
}

function entryFor(site) {
  const key = snapshotKey(site);
  let entry = snapshots.get(key);
  if (!entry) {
    entry = { site, ready: null, building: null, builtAt: 0 };
    snapshots.set(key, entry);
  }
  return entry;
}

/** Sum the live ads in the area and every town within 15 km. */
function liveAdsFor(fact, ctx) {
  let total = 0;
  for (const city of fact.near15) total += ctx.adsFor(fact.state, city);
  return total;
}

/**
 * Turn the area facts into per-state child sitemaps plus their index entries.
 * Must run inside the market's context (the ad queries resolve the market DB).
 * @returns {Promise<{entries:Array<{loc:string,lastmod:string|null}>, children:Map<string,string>}>}
 */
async function buildAreaSnapshot(site) {
  const siteUrl = site.url;
  const country = String(site.country).toLowerCase();
  const entries = [];
  const children = new Map();
  if (!config.areaPages.indexing) return { entries, children };

  const facts = await factsFor(country);
  const ctx = areaIndex.buildContext(country);
  const byState = new Map();
  for (const fact of facts) {
    const liveAds = liveAdsFor(fact, ctx);
    const indexable = areas.isIndexableFacts({
      hasSummary: true,
      liveAds,
      businesses: fact.businesses,
      richNearbyTowns: fact.richNearby,
    });
    if (!indexable) continue;
    const bucket = byState.get(fact.state) || [];
    bucket.push({ fact, liveAds });
    byState.set(fact.state, bucket);
  }

  for (const state of [...byState.keys()].sort()) {
    // Most useful first: live ads, then population, then name.
    const sorted = byState.get(state).sort(
      (a, b) =>
        b.liveAds - a.liveAds ||
        (b.fact.population || 0) - (a.fact.population || 0) ||
        a.fact.name.localeCompare(b.fact.name)
    );
    for (let i = 0; i < sorted.length; i += SITEMAP_URL_LIMIT) {
      const chunk = sorted.slice(i, i + SITEMAP_URL_LIMIT);
      const n = i / SITEMAP_URL_LIMIT + 1;
      const name = n === 1 ? `sitemap-${country}-${state}.xml` : `sitemap-${country}-${state}-${n}.xml`;
      const lastmod = chunk.map((a) => a.fact.lastmod).filter(Boolean).sort().pop() || null;
      entries.push({ loc: `${siteUrl}/${name}`, lastmod });
      children.set(
        name,
        urlsetXml(
          chunk.map((a) => ({
            loc: `${siteUrl}/${country}/${a.fact.state}/${a.fact.slug}/`,
            lastmod: a.fact.lastmod,
            changefreq: 'weekly',
            priority: '0.6',
          }))
        )
      );
    }
    await yieldNow();
  }
  return { entries, children };
}

/** Start a background build; the cached `ready` copy keeps being served. */
function startBuild(entry) {
  const promise = context.run({ site: entry.site }, () => buildAreaSnapshot(entry.site)).then(
    (snap) => {
      entry.ready = snap;
      entry.builtAt = Date.now();
      entry.building = null;
      return snap;
    },
    (err) => {
      entry.building = null;
      throw err;
    }
  );
  entry.building = promise;
  // A build triggered by warm/timer must not surface as an unhandled rejection.
  promise.catch(() => {});
  return promise;
}

/**
 * The cached area part for a market, built on the first request and kept fresh
 * in the background. A later rebuild never makes a request wait.
 */
function areaSnapshotFor(site) {
  const entry = entryFor(site);
  if (entry.ready) {
    if (Date.now() - entry.builtAt > REBUILD_MS && !entry.building) startBuild(entry);
    return entry.ready;
  }
  return entry.building || startBuild(entry);
}

// --- The cheap, fresh part: live ad-detail sitemaps ------------------------

/** Build the capped ad-detail child sitemaps from the live database. */
function adSnapshot(siteUrl) {
  const entries = [];
  const children = new Map();
  const list = ads.allActiveForSitemap();
  for (let i = 0; i < list.length; i += SITEMAP_URL_LIMIT) {
    const chunk = list.slice(i, i + SITEMAP_URL_LIMIT);
    const n = i / SITEMAP_URL_LIMIT + 1;
    const name = n === 1 ? 'sitemap-ads.xml' : `sitemap-ads-${n}.xml`;
    const lastmod = chunk.map((ad) => toLastmod(ad.updated_at || ad.published_at)).filter(Boolean).sort().pop() || null;
    entries.push({ loc: `${siteUrl}/${name}`, lastmod });
    children.set(
      name,
      urlsetXml(
        chunk.map((ad) => ({
          loc: `${siteUrl}${adUrl(ad)}`,
          lastmod: toLastmod(ad.updated_at || ad.published_at),
          changefreq: 'weekly',
          priority: '0.6',
        }))
      )
    );
  }
  return { entries, children };
}

// --- Public API ------------------------------------------------------------

/** The sitemap index: the core sitemap, the fresh ad sitemaps and the cached areas. */
async function indexXml(site) {
  const areaPart = await areaSnapshotFor(site);
  const adPart = adSnapshot(site.url);
  const entries = [{ loc: `${site.url}/sitemap.xml` }, ...adPart.entries, ...areaPart.entries];
  return sitemapIndexXml(entries);
}

/** One child sitemap by name, or null. */
async function childXml(site, name) {
  if (name.startsWith('sitemap-ads')) return adSnapshot(site.url).children.get(name) || null;
  const areaPart = await areaSnapshotFor(site);
  return areaPart.children.get(name) || null;
}

/** Warm one market without waiting for the caller. */
function warm(site) {
  const entry = entryFor(site);
  if (!entry.ready && !entry.building) startBuild(entry);
  return entry.building || Promise.resolve(entry.ready);
}

/** Warm the default market (used at start up). */
function warmDefault() {
  return warm(siteFor(config.defaultSite.country));
}

let timer = null;

/** Start the periodic background rebuild. Safe to call more than once. */
function start() {
  if (timer) return;
  timer = setInterval(() => {
    for (const entry of snapshots.values()) {
      if (!entry.building) startBuild(entry);
    }
  }, REBUILD_MS);
  if (timer.unref) timer.unref();
}

/** Clear all caches (tests). */
function reset() {
  snapshots.clear();
  factsCache.clear();
}

module.exports = {
  indexXml,
  childXml,
  warm,
  warmDefault,
  start,
  reset,
  buildAreaSnapshot,
  scanFacts,
  factsFor,
  SITEMAP_URL_LIMIT,
  REBUILD_MS,
};
