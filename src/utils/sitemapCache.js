'use strict';

/**
 * Cached sitemap builder.
 *
 * The area tree on disk holds ~150k JSON files, so walking it on every sitemap
 * request used tens of seconds of CPU and took the site down. This module walks
 * it at most once per country per settings change, keeps the finished output in
 * memory AND on disk, and never makes a crawler wait for a build:
 *
 *   - On start (and roughly every ten minutes) EVERY enabled country is rebuilt
 *     in the background, one country at a time, yielding to the event loop
 *     between states. The finished output - the index's area entries plus every
 *     area child sitemap - is saved under `data/sitemap-cache/<country>/`, each
 *     file written atomically (a temp file, then a rename).
 *   - At start-up the saved copies are loaded back into memory FIRST, so the
 *     very first request after a restart is answered from disk while the
 *     background rebuild runs.
 *   - A request only ever reads the last good in-memory copy. If (and only if)
 *     there is no copy at all yet - a brand new install with no saved cache -
 *     the caller is told to serve a quick 503 + Retry-After instead of hanging.
 *
 * The live ad-detail sitemaps are deliberately NOT persisted: one small indexed
 * query keeps them fresh on every request, so a newly approved ad shows up at
 * once. Only the expensive, stable area part is cached.
 *
 * Every cache is keyed by country + site URL + indexing switch + rollout set, so
 * changing a switch (or the rolled-out states) produces a new build and never
 * serves the wrong copy.
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');
const context = require('../config/context');
const { siteFor } = require('../config/market');
const { enabledCountries } = require('../config/countries');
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
// The saved per-country index-of-area-children file.
const INDEX_FILE = 'index.json';

const SEGMENT = /^[a-z0-9-]+$/;
const yieldNow = () => new Promise((resolve) => setImmediate(resolve));
// A country with no area children (indexing off, or nothing indexable yet).
const EMPTY_SNAPSHOT = { entries: [], children: new Map() };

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

const snapshots = new Map(); // key -> { site, ready, builtAt, building }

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

// --- Saved output on disk (survives a restart) ------------------------------

function countryDir(country) {
  return path.join(config.sitemapCache.dir, String(country).toLowerCase());
}

/** Write one file atomically: a sibling temp file, then a rename over the target. */
function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * Persist a finished country snapshot (the index's area entries + every area
 * child sitemap). A write failure must never break serving, so it is swallowed -
 * the in-memory copy is already good.
 */
function saveSnapshot(site, snapshot) {
  let dir;
  try {
    dir = countryDir(site.country);
    fs.mkdirSync(dir, { recursive: true });
    const keep = new Set([INDEX_FILE]);
    for (const [name, xml] of snapshot.children) {
      writeAtomic(path.join(dir, name), xml);
      keep.add(name);
    }
    writeAtomic(
      path.join(dir, INDEX_FILE),
      JSON.stringify({ key: snapshotKey(site), savedAt: Date.now(), entries: snapshot.entries })
    );
    // Drop children that are no longer part of this build (e.g. a state emptied).
    for (const name of fs.readdirSync(dir)) {
      if (!keep.has(name)) {
        try {
          fs.rmSync(path.join(dir, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[sitemap-cache] could not save ${dir || site.country}: ${err.message}`);
  }
}

/** Load a country's saved snapshot, or null when absent or saved under another key. */
function loadSaved(site) {
  const dir = countryDir(site.country);
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(path.join(dir, INDEX_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (!saved || saved.key !== snapshotKey(site)) return null;
  const children = new Map();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith('.xml')) continue;
    try {
      children.set(name, fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      /* skip an unreadable child */
    }
  }
  return {
    snapshot: { entries: Array.isArray(saved.entries) ? saved.entries : [], children },
    builtAt: Number(saved.savedAt) || Date.now(),
  };
}

/**
 * Load every enabled country's saved copy into memory. Called once at start-up,
 * before any rebuild, so the first request after a restart has something to
 * serve. Synchronous by design: it runs at boot, never on a request.
 */
function loadFromDisk() {
  for (const country of enabledCountries()) {
    const site = siteFor(country.code);
    const entry = entryFor(site);
    if (entry.ready) continue;
    const loaded = loadSaved(site);
    if (loaded) {
      entry.ready = loaded.snapshot;
      entry.builtAt = loaded.builtAt;
    }
  }
}

// --- Building and warming ---------------------------------------------------

/** Start a background build; the cached `ready` copy keeps being served. */
function startBuild(entry) {
  const promise = context.run({ site: entry.site }, () => buildAreaSnapshot(entry.site)).then(
    (snap) => {
      entry.ready = snap;
      entry.builtAt = Date.now();
      entry.building = null;
      saveSnapshot(entry.site, snap);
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
 * The last good area copy for a market, or null when there is none yet. This is
 * the whole request path: it NEVER waits for a build. When no copy exists it
 * starts one in the background and returns null, so the caller can 503.
 */
function areaSnapshotOrNull(site) {
  // With indexing off there is nothing to build, so the empty copy is always ready.
  if (!config.areaPages.indexing) return EMPTY_SNAPSHOT;
  const entry = entryFor(site);
  if (entry.ready) return entry.ready;
  if (!entry.building) startBuild(entry);
  return null;
}

/**
 * Whether a market has any area copy to serve yet. With indexing off the empty
 * copy is always ready; otherwise a copy is ready once a build (or a saved load)
 * has finished. Used to tell "still building" (503) from "no such state" (404).
 */
function areaReady(site) {
  if (!config.areaPages.indexing) return true;
  const entry = entryFor(site);
  return Boolean(entry.ready);
}

/** Rebuild every enabled country in the background, one at a time. */
async function warmAll() {
  for (const country of enabledCountries()) {
    const entry = entryFor(siteFor(country.code));
    const build = entry.building || startBuild(entry);
    try {
      await build;
    } catch {
      // One country failing must not stop the rest from being warmed.
    }
  }
}

/** Warm one market: build it if it has no copy yet. */
function warm(site) {
  const entry = entryFor(site);
  if (!entry.ready && !entry.building) startBuild(entry);
  return entry.building || Promise.resolve(entry.ready);
}

/** Warm the default market. */
function warmDefault() {
  return warm(siteFor(config.defaultSite.country));
}

/** Country codes that currently have a ready in-memory copy (tests, logs). */
function readyCountries() {
  const out = [];
  for (const country of enabledCountries()) {
    const entry = snapshots.get(snapshotKey(siteFor(country.code)));
    if (entry && entry.ready) out.push(country.code);
  }
  return out;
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

/**
 * The sitemap index: the core sitemap, the fresh ad sitemaps and the cached
 * areas. Returns null when no area copy exists yet (the route then 503s).
 */
function indexXml(site) {
  const areaPart = areaSnapshotOrNull(site);
  if (!areaPart) return null;
  const adPart = adSnapshot(site.url);
  const entries = [{ loc: `${site.url}/sitemap.xml` }, ...adPart.entries, ...areaPart.entries];
  return sitemapIndexXml(entries);
}

/** One child sitemap by name, or null when there is no such/ready child. */
function childXml(site, name) {
  if (name.startsWith('sitemap-ads')) return adSnapshot(site.url).children.get(name) || null;
  const areaPart = areaSnapshotOrNull(site);
  if (!areaPart) return null;
  return areaPart.children.get(name) || null;
}

let timer = null;

/**
 * Start-up: load the saved copies, then rebuild every enabled country in the
 * background (one at a time), and repeat about every ten minutes. Idempotent.
 */
function start() {
  if (timer) return;
  loadFromDisk();
  warmAll();
  timer = setInterval(() => {
    warmAll();
  }, REBUILD_MS);
  if (timer.unref) timer.unref();
}

/** Clear the in-memory caches and the rebuild timer (tests). Saved copies on
 * disk are left alone, so a test can then exercise the cold-start load path. */
function reset() {
  snapshots.clear();
  factsCache.clear();
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  indexXml,
  childXml,
  areaReady,
  warm,
  warmDefault,
  warmAll,
  start,
  reset,
  loadFromDisk,
  readyCountries,
  buildAreaSnapshot,
  scanFacts,
  factsFor,
  SITEMAP_URL_LIMIT,
  REBUILD_MS,
};
