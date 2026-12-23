'use strict';

/**
 * Area-page content loader.
 *
 * One JSON file per suburb/town is dropped by the server team at
 * `<AREAS_DIR>/<cc>/<state>/<slug>.json` (e.g. `data/areas/au/vic/bendigo.json`).
 * Nothing here scrapes: the app only reads the files it is given.
 *
 * Every field is validated. A file that is missing, unreadable, not JSON, or
 * has no usable `name` is skipped with a single log line and this module
 * returns null - it never throws, so one bad file can never take a page down.
 *
 * Two independent switches govern area pages (see src/config/index.js):
 *   - AREA_PAGES_ENABLED (rollout allow-list) decides whether a hub may render
 *     for a given country/state at all; enforced here in `loadArea`.
 *   - AREA_PAGES_INDEXING (kill-switch) decides whether a rendered, rich page
 *     may be indexed / listed in the sitemap; enforced by the routes.
 */

const fs = require('fs');
const path = require('path');
const config = require('./index');
const areaWiki = require('../utils/areaWiki');
const { isValidPostcode } = require('../utils/postcode');

const log = (...args) => console.warn('[areas]', ...args);

// URL/path segment guard: only lowercase slugs can ever touch the filesystem,
// which also rules out path traversal via the route.
const SEGMENT = /^[a-z0-9-]+$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// --- Field normalisers (each returns null / [] when the data is unusable) ---

function normWiki(raw, country) {
  if (!isObject(raw)) return null;
  const extract = str(raw.extract);
  const url = str(raw.url);
  if (!extract || !url) return null;
  // Render-time guard: a stored summary that names a different country than the
  // area is never shown (e.g. a US article left on an Australian page by an
  // older build). The intro and its photo stay hidden and the area counts as
  // having no summary, so the real-info rules (noindex, sitemap) already apply.
  if (areaWiki.namesOtherCountry(extract, country)) return null;
  return {
    extract,
    title: str(raw.title) || null,
    url,
    // Wikimedia text is CC BY-SA 4.0; keep whatever the file states, else default.
    licence: str(raw.licence) || 'CC BY-SA 4.0',
  };
}

// Photos may only come from Wikimedia Commons.
function isCommonsUrl(url) {
  try {
    return /(^|\.)wikimedia\.org$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function normPhoto(raw) {
  if (!isObject(raw)) return null;
  const url = str(raw.url);
  const file = str(raw.file);
  if (!url || !file || !isCommonsUrl(url)) return null;
  const commonsUrl = str(raw.commonsUrl);
  return {
    file,
    url,
    author: str(raw.author) || null,
    licence: str(raw.licence) || null,
    commonsUrl: commonsUrl && isCommonsUrl(commonsUrl) ? commonsUrl : null,
  };
}

function normPopulation(raw) {
  if (!isObject(raw)) return null;
  const value = num(raw.value);
  if (value === null || value <= 0) return null;
  return {
    value,
    year: num(raw.year),
    source: str(raw.source) || null,
    sourceUrl: str(raw.sourceUrl) || null,
  };
}

function normNearby(raw) {
  if (!Array.isArray(raw)) return [];
  // One entry per place. Source files can list the same neighbour more than
  // once (different feeds, slightly different distances), and a repeated link
  // is never useful: the closest distance wins, the first name/order is kept.
  const bySlug = new Map();
  for (const item of raw) {
    if (!isObject(item)) continue;
    const name = str(item.name);
    const slug = str(item.slug);
    if (!name || !slug) continue;
    // km is only shown when it is a real number; unknown stays null.
    const km = num(item.km);
    const prev = bySlug.get(slug);
    if (!prev) bySlug.set(slug, { name, slug, km });
    else if (km !== null && (prev.km === null || km < prev.km)) prev.km = km;
  }
  return [...bySlug.values()];
}

function normPlaces(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!isObject(item)) return null;
      const name = str(item.name);
      const type = str(item.type);
      if (!name || !type) return null;
      return { name, type, osmUrl: str(item.osmUrl) || null };
    })
    .filter(Boolean);
}

function normBusinesses(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!isObject(item)) return null;
      const name = str(item.name);
      const url = str(item.url);
      if (!name || !url) return null;
      return { name, category: str(item.category) || null, url };
    })
    .filter(Boolean);
}

/** Validate and shape a raw file body. Returns null when `name` is missing. */
function normalize(country, state, slug, raw) {
  if (!isObject(raw)) return null;
  const name = str(raw.name);
  if (!name) return null;
  // Values from the file win; otherwise infer from the path it was found at.
  const cc = str(raw.country).toLowerCase() || country;
  const wiki = normWiki(raw.wiki, cc);
  return {
    slug,
    name,
    state: str(raw.state).toLowerCase() || state,
    country: cc,
    // AU local government area; the US may instead carry an optional county.
    lga: str(raw.lga) || null,
    county: str(raw.county) || null,
    // Real coordinates, only when the file carries them (feed Place schema).
    lat: num(raw.lat),
    lng: num(raw.lng),
    wiki,
    // The photo came from the same article, so it is only kept with the intro.
    photo: wiki ? normPhoto(raw.photo) : null,
    population: normPopulation(raw.population),
    nearby: normNearby(raw.nearby),
    places: normPlaces(raw.places),
    businesses: normBusinesses(raw.businesses),
    // Provenance stamps written by the enrichment job (used for sitemap lastmod).
    updated: str(raw.updated) || null,
    lastChecked: str(raw.last_checked) || null,
  };
}

/** Absolute path for an area file, or null when a segment is not a safe slug. */
function areaPath(country, state, slug) {
  const cc = String(country || '').toLowerCase();
  const st = String(state || '').toLowerCase();
  const sl = String(slug || '').toLowerCase();
  if (!SEGMENT.test(cc) || !SEGMENT.test(st) || !SEGMENT.test(sl)) return null;
  return path.join(config.areas.dir, cc, st, `${sl}.json`);
}

// Small mtime cache so a page render does not re-read + re-parse on every hit.
const cache = new Map();

/**
 * Load and validate one area by its URL coordinates.
 * @returns {object|null} the normalised area, or null when there is no usable file.
 */
function loadArea(country, state, slug) {
  // Rollout allow-list (AREA_PAGES_ENABLED): a country/state that is not
  // enabled behaves exactly as if it had no file, so its seeded cities still
  // show plain classifieds but no community hub. Unset means "no restriction".
  if (!config.areaPages.isEnabled(country, state)) return null;

  const file = areaPath(country, state, slug);
  if (!file) return null;

  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    // No file for this area is the normal case (most towns have none yet).
    cache.delete(file);
    return null;
  }

  const cached = cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.area;

  let area = null;
  try {
    area = normalize(
      String(country).toLowerCase(),
      String(state).toLowerCase(),
      String(slug).toLowerCase(),
      JSON.parse(fs.readFileSync(file, 'utf8'))
    );
    if (!area) log(`skipped ${file}: no usable "name"`);
  } catch (err) {
    log(`skipped ${file}: ${err.message}`);
    area = null;
  }

  cache.set(file, { mtimeMs: stat.mtimeMs, area });
  return area;
}

/**
 * Every valid area under a country (optionally one state). Used by the sitemap.
 */
function listAreas(country, state) {
  const cc = String(country || '').toLowerCase();
  if (!SEGMENT.test(cc)) return [];
  const base = path.join(config.areas.dir, cc);

  let states;
  try {
    states = state
      ? [String(state).toLowerCase()]
      : fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }

  const out = [];
  for (const st of states) {
    if (!SEGMENT.test(st)) continue;
    let files;
    try {
      files = fs.readdirSync(path.join(base, st));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const area = loadArea(cc, st, file.slice(0, -5));
      if (area) out.push(area);
    }
  }
  return out;
}

/**
 * The light per-state index written by the area build/enrich jobs
 * (`<cc>/<state>/_index.json`). This is what hub pages read so a long town list
 * never has to open thousands of files per request. Absent file => [].
 * @returns {Array<{slug:string, name:string, population:number|null, postcode:string|null}>}
 */
const INDEX_FILE = '_index.json';
const indexCache = new Map();

function normIndexEntry(raw, country) {
  if (!isObject(raw)) return null;
  const name = str(raw.name);
  const slug = str(raw.slug);
  if (!name || !slug) return null;
  // Render-time postcode guard: a code that does not match the country's own
  // format is dropped rather than shown (e.g. a US ZIP on an AU town).
  const postcode = str(raw.postcode) || null;
  return {
    slug,
    name,
    population: num(raw.population),
    postcode: postcode && isValidPostcode(country, postcode) ? postcode : null,
  };
}

function stateIndex(country, state) {
  const cc = String(country || '').toLowerCase();
  const st = String(state || '').toLowerCase();
  if (!SEGMENT.test(cc) || !SEGMENT.test(st)) return [];
  const file = path.join(config.areas.dir, cc, st, INDEX_FILE);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  const cached = indexCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.index;

  let index = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) index = raw.map((entry) => normIndexEntry(entry, cc)).filter(Boolean);
  } catch {
    index = [];
  }
  indexCache.set(file, { mtimeMs: stat.mtimeMs, index });
  return index;
}

/** How many optional "real" sections (beyond the intro) this area carries. */
function sectionCount(area) {
  if (!area) return 0;
  let n = 0;
  if (area.photo) n += 1;
  if (area.population) n += 1;
  if (area.nearby.length) n += 1;
  if (area.places.length) n += 1;
  if (area.businesses.length) n += 1;
  return n;
}

/**
 * Richness gate. A page counts as rich when it has a Wikipedia extract plus at
 * least two other real sections, or when it already has at least one real post.
 */
function isRich(area, postCount = 0) {
  if (!area) return false;
  if (Number(postCount) > 0) return true;
  const hasWikiIntro = Boolean(area.wiki && area.wiki.extract);
  return hasWikiIntro && sectionCount(area) >= 2;
}

/** A real, verified Wikipedia summary (the wrong-country guard already ran). */
function hasSummary(area) {
  return Boolean(area && area.wiki && area.wiki.extract);
}

/**
 * Count the nearby towns that carry real distance + population + postcode facts
 * by joining the area's own `nearby` list with the light per-state index. Pure
 * (no I/O), so the page, the sitemap and the tests all get the same number.
 * The current area is never counted as its own neighbour.
 */
function richNearbyTownCount(area, indexEntries = []) {
  if (!area || !Array.isArray(area.nearby)) return 0;
  const facts = new Map();
  for (const entry of indexEntries || []) {
    if (entry && entry.slug) facts.set(entry.slug, entry);
  }
  let count = 0;
  for (const near of area.nearby) {
    if (!near || near.slug === area.slug) continue;
    if (!Number.isFinite(near.km)) continue; // needs a real distance
    const fact = facts.get(near.slug);
    if (!fact) continue;
    if (!Number.isFinite(fact.population) || fact.population <= 0) continue;
    if (!fact.postcode) continue;
    count += 1;
  }
  return count;
}

/**
 * THE indexability rule (JOB 2), expressed over measured facts. One function
 * used by the area page, the category page, the sitemap cache and the tests, so
 * the decision can never drift.
 *
 * A page is indexable only when it has a real Wikipedia summary AND at least
 * one of:
 *   - a real live ad within 15 km            (liveAds >= 1),
 *   - at least 3 real directory businesses   (businesses >= 3),
 *   - at least 6 nearby towns with distance plus population and postcode facts
 *                                            (richNearbyTowns >= 6).
 *
 * Counts are measured, never guessed. The sitemap cache passes pre-measured
 * facts; `isIndexable` measures them from an area.
 */
function isIndexableFacts(facts = {}) {
  if (!facts.hasSummary) return false;
  const liveAds = Number(facts.liveAds) || 0;
  const businesses = Number(facts.businesses) || 0;
  const richNearbyTowns = Number(facts.richNearbyTowns) || 0;
  return liveAds >= 1 || businesses >= 3 || richNearbyTowns >= 6;
}

/** Same rule, measured from a loaded area plus its fact counts. */
function isIndexable(area, facts = {}) {
  return isIndexableFacts({
    hasSummary: hasSummary(area),
    liveAds: facts.liveAds,
    businesses: facts.businesses,
    richNearbyTowns: facts.richNearbyTowns,
  });
}

module.exports = {
  areaPath,
  loadArea,
  listAreas,
  stateIndex,
  sectionCount,
  isRich,
  hasSummary,
  richNearbyTownCount,
  isIndexable,
  isIndexableFacts,
  INDEX_FILE,
  // Exposed for tests.
  normalize,
};
