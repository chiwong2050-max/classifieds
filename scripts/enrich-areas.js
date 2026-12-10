#!/usr/bin/env node
'use strict';

/**
 * Area ENRICHMENT job (run by a server admin; NOT started by the web process).
 *
 * Fills the per-area JSON tree (`AREAS_DIR`, one file per town) with real,
 * free data - a Wikipedia summary, a Wikimedia Commons photo, a population and
 * the 8 closest towns - using the free Wikipedia REST + MediaWiki APIs.
 *
 *   node scripts/enrich-areas.js --country AU --batch 500
 *
 * It is batched and resumable: a progress file records every area it has
 * finished, so a re-run continues where it stopped and never re-fetches
 * (network responses are also cached on disk). Only EMPTY fields are filled, so
 * an existing value is never overwritten. Rate-limited to one request per
 * second with a User-Agent that includes support@listnear.app.
 *
 * Nothing is invented: a field with no real source is left as it was.
 *
 * Usage:
 *   node scripts/enrich-areas.js --country au --batch 500
 *   node scripts/enrich-areas.js --country au --state vic --batch 100 --dry-run
 *
 * Options:
 *   --country <cc>       ISO country code (required)
 *   --state <slug>       limit to one state/region slug
 *   --batch <n>          areas to process this run           (default 500)
 *   --out <dir>          per-area JSON tree to enrich        (default data/areas)
 *   --sources <dir>      tidy source tree (coords + meta)    (default data/areas-src)
 *   --progress <file>    progress file                       (default .cache/areas/enrich-<cc>.json)
 *   --cache <dir>        network cache                       (default .cache/areas)
 *   --nearby-limit <n>   neighbours per area                 (default 8)
 *   --nearby-max-km <n>  neighbour radius in km              (default 120)
 *   --dry-run            select + log, write nothing, no network
 *   --help               show this message
 */

const fs = require('fs');
const path = require('path');

const lib = require('./areas/lib');
const network = require('./areas/network');
const REGIONS = require('../src/config/regions');
const areaWiki = require('../src/utils/areaWiki');
const { isValidPostcode } = require('../src/utils/postcode');
const { normalize, similarity } = require('../src/utils/fuzzy');

const ROOT = path.resolve(__dirname, '..');
const TAG = '[areas:enrich]';
const log = (...args) => console.log(TAG, new Date().toISOString(), ...args);

const DEFAULTS = {
  out: 'data/areas',
  sources: 'data/areas-src',
  cache: '.cache/areas',
  batch: 500,
  nearbyLimit: 8,
  nearbyMaxKm: 120,
};

const INDEX_FILE = '_index.json';

// A geosearch title must match the place name at least this closely.
const TITLE_MIN_SCORE = 0.85;

// --- Pure helpers (exported for tests) --------------------------------------

/**
 * Derive a Wikimedia Commons photo from a Wikipedia summary. Commons only: a
 * thumbnail hosted elsewhere is ignored rather than shown.
 * @returns {{file:string, url:string}|null}
 */
function commonsFileNameFromUrl(src) {
  if (!src) return null;
  let raw = String(src);
  try {
    raw = new URL(raw).pathname;
  } catch {
    raw = raw.split('#')[0].split('?')[0];
  }
  let file = raw.split('/').pop() || '';
  try {
    file = decodeURIComponent(file);
  } catch {
    /* keep the raw segment */
  }
  file = file.replace(/^\d+px-/, '').trim();
  if (!file) return null;
  // Maps, documents and other non-photos are not used as the area photo.
  if (/\.(svg|pdf|tif|tiff|djvu|ogg|ogv|webm|stl|wav|mp3|midi|mid)$/i.test(file)) return null;
  if (!/\.(jpe?g|png|gif|webp|bmp)$/i.test(file)) return null;
  return file;
}

function deriveCommonsPhoto(summary) {
  if (!summary) return null;
  const orig = summary.originalimage && summary.originalimage.source;
  const thumb = summary.thumbnail && summary.thumbnail.source;
  const src = orig || thumb;
  if (!src || !/\/wikipedia\/commons\//.test(src)) return null;
  const file = commonsFileNameFromUrl(src);
  if (!file) return null;
  return { file };
}

/** Pick the geosearch result whose title matches the place name. */
function pickTitle(name, rows) {
  const target = normalize(name);
  if (!target) return null;
  let best = null;
  let bestScore = 0;
  for (const row of rows || []) {
    const title = String(row.title || '').split(',')[0];
    const score = similarity(target, normalize(title));
    if (score > bestScore) {
      bestScore = score;
      best = row.title;
    }
  }
  return bestScore >= TITLE_MIN_SCORE ? best : null;
}

/**
 * Fill only the empty fields of an area (never overwrite existing data) and
 * stamp `last_checked`. Returns a new object.
 */
function enrichArea(raw, { wiki = null, photo = null, population = null, nearby = null, today } = {}) {
  const out = { ...raw };
  if (!out.wiki && wiki) out.wiki = wiki;
  if (!out.photo && photo) out.photo = photo;
  if (!out.population && population) out.population = population;
  if ((!Array.isArray(out.nearby) || out.nearby.length === 0) && Array.isArray(nearby) && nearby.length) {
    out.nearby = nearby;
  }
  if (today) out.last_checked = today;
  return out;
}

/**
 * Build the light per-state index the hub pages read. A postcode is only kept
 * when it matches the country's own format AND the record's own country matches
 * the area's (never a US ZIP next to an Australian town).
 */
function buildStateIndex(areas, meta = {}, country = null) {
  return areas
    .map((a) => {
      const cc = String(a.country || country || '').toLowerCase();
      const entry = meta[a.slug];
      let postcode = (entry && entry.postcodes && entry.postcodes[0]) || null;
      if (postcode) {
        const entryCountry = String((entry && entry.country) || '').toLowerCase();
        if ((entryCountry && entryCountry !== cc) || !isValidPostcode(cc, postcode)) postcode = null;
      }
      return {
        slug: a.slug,
        name: a.name,
        population: (a.population && a.population.value) || null,
        postcode,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// --- File helpers -----------------------------------------------------------

function listStateDirs(outDir, cc, state) {
  const base = path.join(outDir, cc);
  try {
    if (state) return [state];
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** Every area JSON file (excluding the state index) under <out>/<cc>[/<state>]. */
function listAreaFiles(outDir, cc, state) {
  const out = [];
  for (const st of listStateDirs(outDir, cc, state)) {
    let files;
    try {
      files = fs.readdirSync(path.join(outDir, cc, st));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json') || f === INDEX_FILE) continue;
      out.push({ file: path.join(outDir, cc, st, f), state: st, slug: f.slice(0, -5) });
    }
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readProgress(file) {
  const data = readJson(file);
  return new Set((data && data.done) || []);
}

function writeProgress(file, done) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { done: [...done].sort(), updated: new Date().toISOString() });
}

// --- Network lookup ---------------------------------------------------------

/**
 * Resolve the Wikipedia summary for an area: prefer a known article title,
 * otherwise a geosearch within 5 km whose title matches the place name.
 */
async function lookupWiki({ name, lat, lon, titleHint }, { cacheDir, minIntervalMs } = {}) {
  let title = titleHint ? String(titleHint).split(':').pop() : null;
  if (!title) {
    const rows = await network.wikiGeosearch(lat, lon, { radiusKm: 5, limit: 5, cacheDir, minIntervalMs });
    title = pickTitle(name, rows);
  }
  if (!title) return null;
  return network.wikiSummary(title, { cacheDir, minIntervalMs });
}

// --- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const [rawKey, inline] = token.slice(2).split('=');
      const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (inline !== undefined) args[key] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { args[key] = argv[i + 1]; i += 1; }
      else args[key] = true;
    } else {
      args._.push(token);
    }
  }
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      'Enrich the per-area JSON tree from Wikipedia + Wikimedia Commons.',
      '',
      'Usage:',
      '  node scripts/enrich-areas.js --country AU --batch 500',
      '',
      `  --batch <n>          areas to process this run  (default ${DEFAULTS.batch})`,
      `  --out <dir>          JSON tree to enrich        (default ${DEFAULTS.out})`,
      `  --sources <dir>      tidy source tree           (default ${DEFAULTS.sources})`,
      `  --nearby-limit <n>   neighbours per area        (default ${DEFAULTS.nearbyLimit})`,
      '',
    ].join('\n')
  );
}

/** Rebuild the light per-state index for the given states. */
function writeStateIndexes(outDir, cc, states, meta) {
  for (const st of states) {
    const dir = path.join(outDir, cc, st);
    const entries = [];
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json') || f === INDEX_FILE) continue;
      const raw = readJson(path.join(dir, f));
      if (!raw || !raw.name) continue;
      entries.push({ slug: f.slice(0, -5), name: raw.name, population: raw.population || null, country: raw.country || cc });
    }
    writeJsonAtomic(path.join(dir, INDEX_FILE), buildStateIndex(entries, meta, cc));
  }
}

/**
 * @returns {Promise<{processed:number, remaining:number, dryRun:boolean}>}
 */
async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { printHelp(); return { help: true }; }

  const country = args.country ? String(args.country).toLowerCase() : null;
  if (!country || !REGIONS[country]) {
    throw new Error(`--country is required and must have region data (got "${country || ''}")`);
  }
  const state = args.state ? String(args.state).toLowerCase() : null;
  const outDir = path.resolve(ROOT, args.out || DEFAULTS.out);
  const srcDir = path.resolve(ROOT, args.sources || DEFAULTS.sources);
  const cacheDir = path.resolve(ROOT, args.cache || DEFAULTS.cache);
  const progressFile = path.resolve(ROOT, args.progress || path.join(DEFAULTS.cache, `enrich-${country}.json`));
  const batch = args.batch ? Math.max(1, parseInt(args.batch, 10)) : DEFAULTS.batch;
  const nearbyLimit = args.nearbyLimit ? parseInt(args.nearbyLimit, 10) : DEFAULTS.nearbyLimit;
  const nearbyMaxKm = args.nearbyMaxKm ? Number(args.nearbyMaxKm) : DEFAULTS.nearbyMaxKm;
  const dryRun = Boolean(args.dryRun);

  log(`start country=${country} state=${state || 'all'} out=${outDir} batch=${batch}${dryRun ? ' dry-run' : ''}`);

  const src = lib.loadSources(srcDir, { maxKm: nearbyMaxKm, limit: nearbyLimit });
  const meta = readJson(path.join(srcDir, 'meta.json')) || {};
  const files = listAreaFiles(outDir, country, state);
  const progress = readProgress(progressFile);
  const pending = files.filter((f) => !progress.has(f.slug));
  const chosen = pending.slice(0, batch);

  log(`areas=${files.length} done=${progress.size} pending=${pending.length} this-run=${chosen.length}`);
  if (dryRun) {
    log(`dry-run: would enrich ${chosen.length} area(s); first: ${chosen.slice(0, 5).map((f) => f.slug).join(', ') || '(none)'}`);
    return { dryRun: true, processed: 0, remaining: pending.length };
  }

  const today = new Date().toISOString().slice(0, 10);
  const touchedStates = new Set();
  let processed = 0;

  for (const item of chosen) {
    const raw = readJson(item.file);
    if (!raw || !raw.name) {
      progress.add(item.slug); // nothing to do; do not retry forever
      continue;
    }
    const md = meta[item.slug] || {};
    const coords = src.coords.get(item.slug) || {};

    let wiki = raw.wiki || null;
    let photo = raw.photo || null;
    if (!wiki) {
      try {
        const summary = await lookupWiki(
          { name: raw.name, lat: coords.lat, lon: coords.lon, titleHint: md.wikipedia },
          { cacheDir }
        );
        if (summary && summary.extract && summary.url) {
          // Acceptance gate: store a summary (and its photo) ONLY when the
          // article really is about this place. A namesake in another country is
          // rejected, so no summary and no photo are written (see
          // src/utils/areaWiki.js). Nothing is guessed.
          const verdict = areaWiki.matchSummary(
            { extract: summary.extract, title: summary.title, url: summary.url },
            {
              country,
              state: item.state,
              areaLat: coords.lat,
              areaLng: coords.lon,
              geonamesWiki: md.wikipedia,
            }
          );
          if (verdict.ok) {
            wiki = { extract: summary.extract, title: summary.title || null, url: summary.url, licence: 'CC BY-SA 4.0' };
            const commons = deriveCommonsPhoto(summary);
            if (commons && !photo) {
              const info = await network.commonsImageInfo(commons.file, { cacheDir });
              // Only store a photo when Commons gave a real, checked thumb URL.
              if (info && info.thumbUrl) {
                photo = {
                  file: info.file || commons.file,
                  url: info.thumbUrl,
                  author: info.author || null,
                  licence: info.licence || null,
                  commonsUrl: info.commonsUrl || `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(commons.file)}`,
                  checked: new Date().toISOString(),
                };
              }
            }
          } else {
            log(`wiki rejected for ${item.slug}: ${verdict.reason}`);
          }
        }
      } catch (err) {
        log(`wiki lookup failed for ${item.slug}: ${err.message}`);
      }
    }

    const population = md.population
      ? { value: md.population, year: null, source: 'GeoNames', sourceUrl: md.geonames_id ? `https://www.geonames.org/${md.geonames_id}` : null }
      : null;

    const next = enrichArea(raw, { wiki, photo, population, nearby: src.autoNearby.get(item.slug) || null, today });
    writeJsonAtomic(item.file, next);
    progress.add(item.slug);
    touchedStates.add(item.state);
    processed += 1;
    if (processed % 50 === 0) {
      writeProgress(progressFile, progress);
      log(`progress: ${processed}/${chosen.length}`);
    }
  }

  writeProgress(progressFile, progress);
  if (touchedStates.size) writeStateIndexes(outDir, country, [...touchedStates], meta);
  log(`done: enriched ${processed} area(s); remaining pending ${Math.max(0, pending.length - chosen.length)}`);
  return { processed, remaining: Math.max(0, pending.length - chosen.length) };
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(TAG, 'failed:', err.message); process.exit(1); });
}

module.exports = {
  main,
  parseArgs,
  deriveCommonsPhoto,
  commonsFileNameFromUrl,
  pickTitle,
  enrichArea,
  buildStateIndex,
  listAreaFiles,
  lookupWiki,
  DEFAULTS,
  INDEX_FILE,
};
