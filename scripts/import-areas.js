#!/usr/bin/env node
'use strict';

/**
 * Area IMPORT job (run by a server admin; NOT started by the web process).
 *
 * Loads populated places for ONE country from the free GeoNames dumps and
 * upserts them into the tidy source tree that `scripts/areas/build.js` already
 * consumes (`areas.csv` + `towns.tsv` + a `meta.json` provenance file). It does
 * not touch the area JSON the app reads - that is build.js / enrich-areas.js.
 *
 *   node scripts/import-areas.js --country AU [--state VIC] [--limit 5000] [--dry-run]
 *
 * Sources (download + unzip yourself; the script never downloads):
 *   cities500.txt          https://download.geonames.org/export/dump/cities500.zip
 *                          (or the per-country file, e.g. AU.zip)
 *   admin1CodesASCII.txt   https://download.geonames.org/export/dump/admin1CodesASCII.txt
 *   admin2Codes.txt        https://download.geonames.org/export/dump/admin2Codes.txt
 *   postal codes           https://download.geonames.org/export/dump/<CC>.zip  (per country)
 *
 * Only feature class P (populated places) is read. Nothing is invented: a row
 * whose state cannot be resolved to a real region is skipped with a log line.
 *
 * Honesty / safety rules:
 *   - Upsert only. Existing places are never deleted or rewritten, so a re-run
 *     can never lose data or overwrite a field that already has a value.
 *   - Dedupe: the same name in the same state within 2 km is one place.
 *   - Distances come only from real coordinates, so every imported place is
 *     written `unique=true` in towns.tsv.
 *
 * Usage:
 *   node scripts/import-areas.js --country au --state vic
 *   node scripts/import-areas.js --country us --state ca --limit 5000
 *
 * Options:
 *   --country <cc>     ISO country code (required)
 *   --state <slug>     limit to one state/region slug (e.g. vic)
 *   --limit <n>        add at most n NEW places this run, biggest first
 *   --out <dir>        source tree to upsert          (default data/areas-src)
 *   --cities <file>    GeoNames cities file           (default .cache/geonames/cities500.txt)
 *   --admin1 <file>    admin1 code -> name file       (default .cache/geonames/admin1CodesASCII.txt)
 *   --admin2 <file>    admin2 code -> name file       (default .cache/geonames/admin2Codes.txt)
 *   --postcodes <file> GeoNames postal code file      (optional)
 *   --dry-run          compute + log, write nothing
 *   --help             show this message
 */

const fs = require('fs');
const path = require('path');

const lib = require('./areas/lib');
const REGIONS = require('../src/config/regions');
const { isValidPostcode } = require('../src/utils/postcode');

const ROOT = path.resolve(__dirname, '..');
const TAG = '[areas:import]';
const log = (...args) => console.log(TAG, new Date().toISOString(), ...args);

const DEFAULTS = {
  out: 'data/areas-src',
  cities: '.cache/geonames/cities500.txt',
  admin1: '.cache/geonames/admin1CodesASCII.txt',
  admin2: '.cache/geonames/admin2Codes.txt',
  dedupeKm: 2,
};

// admin1 display name -> our region slug, for countries whose GeoNames admin1
// code is not already the region slug. (AU GeoNames codes are the state
// abbreviations, so this is a safety net only; nothing here is invented.)
const STATE_NAME_ALIASES = {
  au: {
    'new-south-wales': 'nsw',
    victoria: 'vic',
    queensland: 'qld',
    'south-australia': 'sa',
    'western-australia': 'wa',
    tasmania: 'tas',
    'northern-territory': 'nt',
    'australian-capital-territory': 'act',
  },
};

// --- GeoNames parsers (pure; exported for tests) ----------------------------

const truthy = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());

/** `AU.VIC\tVictoria\t...` -> Map "au.vic" => "Victoria". */
function parseAdminCodes(text) {
  const map = new Map();
  if (!text) return map;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const cells = line.split('\t');
    if (cells.length < 2) continue;
    map.set(cells[0].trim().toLowerCase(), cells[1].trim());
  }
  return map;
}

function regionSlugs(country) {
  return new Set(Object.keys((REGIONS[country] || {})));
}

/**
 * Map a GeoNames admin1 code + name to one of our real region slugs.
 * @returns {string|null} the region slug, or null when it cannot be mapped.
 */
function resolveState(country, admin1Code, admin1Name, aliases = STATE_NAME_ALIASES) {
  const slugs = regionSlugs(country);
  if (!slugs.size) return null;
  const code = String(admin1Code || '').trim().toLowerCase();
  if (slugs.has(code)) return code;
  const nameSlug = lib.slugify(admin1Name || '');
  if (slugs.has(nameSlug)) return nameSlug;
  const alias = (aliases[country] || {})[nameSlug];
  if (alias && slugs.has(alias)) return alias;
  return null;
}

/**
 * Parse a GeoNames "cities" file (tab separated, no header). Populated places
 * only (feature class P). Returns raw candidate records with real coordinates.
 */
function parseCities(text, {
  country,
  state = null,
  admin1 = new Map(),
  admin2 = new Map(),
  aliases,
} = {}) {
  const cc = String(country || '').toLowerCase();
  const out = [];
  if (!text) return out;
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const c = line.split('\t');
    if (c.length < 19) continue;
    if (String(c[6]).toUpperCase() !== 'P') continue; // feature class P only
    if (String(c[8]).toLowerCase() !== cc) continue;
    const name = (c[1] || '').trim();
    if (!name) continue;
    const lat = Number(c[4]);
    const lon = Number(c[5]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const st = resolveState(cc, c[10], admin1.get(`${cc}.${String(c[10]).toLowerCase()}`), aliases);
    if (!st) continue; // unknown region -> skip, never invent a state
    if (state && st !== String(state).toLowerCase()) continue;
    const population = Number(c[14]);
    const a2 = admin2.get(`${cc}.${String(c[10]).toLowerCase()}.${String(c[11]).toLowerCase()}`);
    out.push({
      geonames_id: String(c[0]),
      name,
      state: st,
      country: cc,
      lga: a2 || null,
      county: a2 || null,
      lat,
      lon,
      population: Number.isFinite(population) && population > 0 ? population : null,
    });
  }
  return out;
}

/**
 * Parse a GeoNames postal-code file. Columns are tab separated:
 * country, postal_code, place_name, admin1_name, admin1_code, ...
 *
 * A code is accepted only when it matches that country's own format (AU 4
 * digits, US 5 digits, ...) AND the record's own country is this country
 * (`c[0] === cc`). A US ZIP can therefore never be attached to an AU town.
 * @returns {Map<string, string>} `${stateSlug}|${normName}` => "postcode postcode"
 */
function parsePostcodes(text, { country, admin1 = new Map() } = {}) {
  const cc = String(country || '').toLowerCase();
  const map = new Map();
  if (!text) return map;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const c = line.split('\t');
    if (c.length < 5) continue;
    if (String(c[0]).toLowerCase() !== cc) continue;
    const name = (c[2] || '').trim();
    const code = (c[1] || '').trim();
    if (!name || !code) continue;
    if (!isValidPostcode(cc, code)) continue; // wrong format for this country
    const st = resolveState(cc, c[4], admin1.get(`${cc}.${String(c[4]).toLowerCase()}`));
    if (!st) continue;
    const key = `${st}|${lib.slugify(name)}`;
    const existing = map.get(key);
    map.set(key, existing ? `${existing} ${code}` : code);
  }
  return map;
}

// --- Upsert (pure) ----------------------------------------------------------

/**
 * Merge incoming candidates into the existing place list.
 *
 * Only genuinely new places are added: a candidate that matches an existing
 * place (same state, same normalised name, within `dedupeKm`) is a duplicate
 * and skipped, as is a duplicate of an earlier candidate. Existing rows are
 * returned untouched.
 *
 * @returns {{ places:object[], coords:Map<string,{lat:number,lon:number}>,
 *            added:object[], meta:object }}
 */
function mergePlaces(existing, incoming, { meta = {}, dedupeKm = DEFAULTS.dedupeKm } = {}) {
  const places = existing.map((p) => ({ ...p }));
  const coords = new Map();
  for (const p of places) {
    if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) coords.set(p.slug, { lat: p.lat, lon: p.lon });
  }
  const nextMeta = { ...meta };

  // Index existing positions by state + normalised name for the 2 km check.
  const index = new Map();
  const addIndex = (p) => {
    const key = `${p.state}|${lib.slugify(p.name)}`;
    const list = index.get(key) || [];
    list.push({ lat: p.lat, lon: p.lon });
    index.set(key, list);
  };
  for (const p of places) addIndex(p);

  const usedSlugs = new Set(places.map((p) => `${p.state}/${p.slug}`));
  const isDuplicate = (candidate) => {
    const key = `${candidate.state}|${lib.slugify(candidate.name)}`;
    for (const pt of index.get(key) || []) {
      if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lon)) return true; // no coord -> treat as dup
      if (lib.haversineKm(pt, { lat: candidate.lat, lon: candidate.lon }) < dedupeKm) return true;
    }
    return false;
  };
  const uniqueSlug = (candidate) => {
    const base = lib.slugify(candidate.name);
    let slug = base;
    let n = 1;
    while (usedSlugs.has(`${candidate.state}/${slug}`)) {
      n += 1;
      slug = `${base}-${n}`;
    }
    return slug;
  };

  const added = [];
  for (const candidate of incoming) {
    if (isDuplicate(candidate)) continue;
    const slug = uniqueSlug(candidate);
    const place = {
      name: candidate.name,
      state: candidate.state,
      country: candidate.country,
      lga: candidate.lga || '',
      county: candidate.county || '',
      slug,
      postcode: candidate.postcode || '',
      lat: candidate.lat,
      lon: candidate.lon,
    };
    places.push(place);
    coords.set(slug, { lat: place.lat, lon: place.lon });
    usedSlugs.add(`${place.state}/${slug}`);
    addIndex(place);
    added.push(place);
    nextMeta[slug] = {
      geonames_id: candidate.geonames_id || null,
      name: place.name,
      state: place.state,
      country: place.country,
      lat: place.lat,
      lon: place.lon,
      population: candidate.population ?? null,
      postcodes: place.postcode ? place.postcode.split(/\s+/).filter(Boolean) : [],
      source: 'geonames',
      created: (meta[slug] && meta[slug].created) || null,
    };
  }
  return { places, coords, added, meta: nextMeta };
}

// --- Tidy tree read/write ---------------------------------------------------

function readText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/** Read the existing tidy source tree (missing files are simply empty). */
function readSrc(dir) {
  const places = [];
  const csv = readText(path.join(dir, 'areas.csv'));
  if (csv) {
    for (const row of lib.parseRecords(csv, ',')) {
      if (!row.name || !row.state || !row.country) continue;
      places.push({
        name: row.name,
        state: String(row.state).toLowerCase(),
        country: String(row.country).toLowerCase(),
        lga: row.lga || '',
        county: row.county || '',
        slug: (row.slug || lib.slugify(row.name)).toLowerCase(),
        postcode: row.postcode || '',
        lat: NaN,
        lon: NaN,
      });
    }
  }
  // Coordinates live in towns.tsv; attach them so duplicates compare by distance.
  const tsv = readText(path.join(dir, 'towns.tsv'));
  if (tsv) {
    const bySlug = new Map(places.map((p) => [p.slug, p]));
    for (const row of lib.parseRecords(tsv, '\t')) {
      const p = bySlug.get(String(row.slug || '').toLowerCase());
      if (!p) continue;
      const lat = Number(row.lat);
      const lon = Number(row.lon);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        p.lat = lat;
        p.lon = lon;
      }
    }
  }
  let meta = {};
  const metaText = readText(path.join(dir, 'meta.json'));
  if (metaText) {
    try {
      meta = JSON.parse(metaText);
    } catch {
      meta = {};
    }
  }
  return { places, meta };
}

function toCsv(places) {
  const esc = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = 'name,state,country,lga,county,slug,postcode';
  const rows = places.map((p) => [p.name, p.state, p.country, p.lga, p.county, p.slug, p.postcode].map(esc).join(','));
  return `${[header, ...rows].join('\n')}\n`;
}

function toTsv(places, coords) {
  const header = 'slug\tname\tlat\tlon\tunique';
  const rows = places.map((p) => {
    const c = coords.get(p.slug);
    const unique = c && Number.isFinite(c.lat) && Number.isFinite(c.lon) ? 'true' : 'false';
    const lat = c ? c.lat : '';
    const lon = c ? c.lon : '';
    return `${p.slug}\t${p.name}\t${lat}\t${lon}\t${unique}`;
  });
  return `${[header, ...rows].join('\n')}\n`;
}

/** Write the tidy tree atomically (staging + rename), idempotent. */
function writeSrc(dir, { places, coords, meta }) {
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  for (const slug of Object.keys(meta)) {
    if (!meta[slug].created) meta[slug].created = now;
  }
  const write = (name, body) => {
    const tmp = path.join(dir, `.${name}.tmp-${process.pid}`);
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, path.join(dir, name));
  };
  write('areas.csv', toCsv(places));
  write('towns.tsv', toTsv(places, coords));
  write('meta.json', `${JSON.stringify(meta, null, 2)}\n`);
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
      'Import GeoNames populated places into the tidy areas-src tree.',
      '',
      'Usage:',
      '  node scripts/import-areas.js --country AU [--state VIC] [--limit 5000] [--dry-run]',
      '',
      `  --cities <file>    GeoNames cities file   (default ${DEFAULTS.cities})`,
      `  --admin1 <file>    admin1 code -> name    (default ${DEFAULTS.admin1})`,
      `  --admin2 <file>    admin2 code -> name    (default ${DEFAULTS.admin2})`,
      '  --postcodes <file> GeoNames postal file   (optional)',
      '',
    ].join('\n')
  );
}

/**
 * @returns {Promise<{places:number, added:object[], dryRun:boolean}>}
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
  const citiesFile = path.resolve(ROOT, args.cities || DEFAULTS.cities);
  const admin1File = path.resolve(ROOT, args.admin1 || DEFAULTS.admin1);
  const admin2File = path.resolve(ROOT, args.admin2 || DEFAULTS.admin2);
  const postcodesFile = args.postcodes ? path.resolve(ROOT, args.postcodes) : null;
  const limit = args.limit ? Math.max(0, parseInt(args.limit, 10)) : 0;
  const dryRun = Boolean(args.dryRun);

  log(`start country=${country} state=${state || 'all'} cities=${citiesFile} out=${outDir}${dryRun ? ' dry-run' : ''}`);

  const citiesText = readText(citiesFile);
  if (citiesText === null) {
    throw new Error(
      `GeoNames cities file not found: ${citiesFile}\n` +
      'Download and unzip cities500.zip (or the per-country file) from ' +
      'https://download.geonames.org/export/dump/ into .cache/geonames/.'
    );
  }
  const admin1 = parseAdminCodes(readText(admin1File));
  const admin2 = parseAdminCodes(readText(admin2File));
  const postcodes = postcodesFile ? parsePostcodes(readText(postcodesFile), { country, admin1 }) : new Map();

  const candidates = parseCities(citiesText, { country, state, admin1, admin2 });
  for (const c of candidates) {
    const pc = postcodes.get(`${c.state}|${lib.slugify(c.name)}`);
    if (pc) c.postcode = pc;
  }
  log(`parsed ${candidates.length} populated place(s) for ${country}${state ? `/${state}` : ''}`);

  const existing = readSrc(outDir);
  const { places, coords, added, meta } = mergePlaces(existing.places, candidates, {
    meta: existing.meta,
    dedupeKm: DEFAULTS.dedupeKm,
  });
  log(`existing=${existing.places.length} new-candidates=${added.length} total=${places.length}`);

  // A run advances through the country biggest-first: order the *new* places by
  // population and cap them, so a later run picks up the next batch.
  const ranked = added
    .map((p) => ({ p, pop: (meta[p.slug] && meta[p.slug].population) || 0 }))
    .sort((a, b) => b.pop - a.pop)
    .map((x) => x.p);
  const chosen = limit > 0 ? ranked.slice(0, limit) : ranked;

  if (dryRun) {
    log(`dry-run: would add ${chosen.length} place(s); first: ${chosen.slice(0, 5).map((p) => p.slug).join(', ') || '(none)'}`);
    return { dryRun: true, places: places.length, added: chosen };
  }

  // Re-merge with only the chosen additions so the tree reflects the cap.
  const chosenAsia = new Set(chosen.map((p) => p.slug));
  const before = new Set(existing.places.map((p) => p.slug));
  const finalPlaces = places.filter((p) => before.has(p.slug) || chosenAsia.has(p.slug));
  const finalCoords = new Map();
  for (const p of finalPlaces) if (coords.has(p.slug)) finalCoords.set(p.slug, coords.get(p.slug));
  const finalMeta = {};
  for (const slug of Object.keys(meta)) if (before.has(slug) || chosenAsia.has(slug)) finalMeta[slug] = meta[slug];

  writeSrc(outDir, { places: finalPlaces, coords: finalCoords, meta: finalMeta });
  log(`wrote ${finalPlaces.length} place(s) to ${outDir} (added ${chosen.length})`);
  return { places: finalPlaces.length, added: chosen };
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(TAG, 'failed:', err.message); process.exit(1); });
}

module.exports = {
  main,
  parseArgs,
  parseAdminCodes,
  resolveState,
  parseCities,
  parsePostcodes,
  mergePlaces,
  readSrc,
  writeSrc,
  DEFAULTS,
  STATE_NAME_ALIASES,
};
