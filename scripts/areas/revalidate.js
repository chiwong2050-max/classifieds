#!/usr/bin/env node
'use strict';

/**
 * One-off cleanup: re-check every stored area summary and postcode against the
 * matching rules and clear the ones that are wrong.
 *
 *   node scripts/areas/revalidate.js --dry-run
 *   node scripts/areas/revalidate.js --apply
 *
 * `--dry-run` (also the default) prints how many areas would lose a wrong
 * summary and how many index entries would lose a wrong postcode, and lists the
 * first 30 of each. It writes nothing.
 *
 * `--apply` clears ONLY the failing fields:
 *   - an area whose stored summary names a different country than the area has
 *     its `wiki`, `photo` and `wikipedia` fields removed;
 *   - a postcode in a per-state index that does not match the country's format
 *     is set to null.
 * It never deletes an area file, never changes any other field, and never
 * touches ads or the database. The cleared slugs are written to a text file so
 * the change can be undone.
 *
 * A summary is only cleared when we can prove it is about somewhere else (the
 * text names another country) - the same rule the build and render guards use
 * (src/utils/areaWiki.js). A summary with no country evidence is left alone.
 *
 * Where it runs: on the machine that holds the area JSON tree. Do not run it
 * against a live database; it only reads and writes JSON files under --areas.
 *
 * Options:
 *   --areas <dir>    area JSON tree to check   (default data/areas)
 *   --report <file>  cleared-slug report file  (default data/area-revalidate-cleared.txt)
 *   --apply          clear the wrong fields (default is a dry run)
 *   --limit <n>      list at most n slugs per category (default 30)
 *   --help           show this message
 */

const fs = require('fs');
const path = require('path');

const areaWiki = require('../../src/utils/areaWiki');
const { isValidPostcode } = require('../../src/utils/postcode');

const ROOT = path.resolve(__dirname, '../..');
const TAG = '[areas:revalidate]';
const log = (...args) => console.log(TAG, new Date().toISOString(), ...args);

const DEFAULTS = {
  areas: 'data/areas',
  report: 'data/area-revalidate-cleared.txt',
  listLimit: 30,
};

const INDEX_FILE = '_index.json';

// --- Pure checks (exported for tests) ---------------------------------------

/**
 * Is a stored summary wrong for its area? True only when the text names a
 * different country than the area (e.g. a US article on an Australian area).
 */
function summaryIsWrong(rawArea, country, state = null) {
  const extract = rawArea && rawArea.wiki && rawArea.wiki.extract;
  if (!extract) return false;
  return areaWiki.namesOtherCountry(extract, country, state);
}

/** Is a stored postcode wrong for its country? True when it fails the format. */
function postcodeIsWrong(country, postcode) {
  if (!postcode) return false;
  return !isValidPostcode(country, postcode);
}

// --- File walking -----------------------------------------------------------

/** Every `{file, country, state, slug}` area JSON file under the tree. */
function listAreaFiles(areasDir) {
  const out = [];
  let countries;
  try {
    countries = fs.readdirSync(areasDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const c of countries) {
    const cc = c.name.toLowerCase();
    const ccDir = path.join(areasDir, c.name);
    let states;
    try {
      states = fs.readdirSync(ccDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const s of states) {
      const st = s.name.toLowerCase();
      const stDir = path.join(ccDir, s.name);
      let files;
      try {
        files = fs.readdirSync(stDir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.json') || f === INDEX_FILE) continue;
        out.push({ file: path.join(stDir, f), country: cc, state: st, slug: f.slice(0, -5) });
      }
    }
  }
  return out;
}

/** Every `{file, country, state}` state-index file under the tree. */
function listIndexFiles(areasDir) {
  const out = [];
  let countries;
  try {
    countries = fs.readdirSync(areasDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const c of countries) {
    const cc = c.name.toLowerCase();
    let states;
    try {
      states = fs.readdirSync(path.join(areasDir, c.name), { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const s of states) {
      const file = path.join(areasDir, c.name, s.name, INDEX_FILE);
      if (fs.existsSync(file)) out.push({ file, country: cc, state: s.name.toLowerCase() });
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

// --- Core -------------------------------------------------------------------

/**
 * Scan (and, when `apply`, clean) the tree.
 * @returns {{ summarySlugs:string[], postcodeSlugs:string[], summaryTotal:number,
 *            postcodeTotal:number, applied:boolean }}
 */
function revalidateAreas({ areasDir, apply = false } = {}) {
  const summarySlugs = [];
  const postcodeSlugs = [];

  for (const area of listAreaFiles(areasDir)) {
    const raw = readJson(area.file);
    if (!raw) continue;
    if (summaryIsWrong(raw, area.country, area.state)) {
      summarySlugs.push(`${area.country}/${area.state}/${area.slug}`);
      if (apply) {
        delete raw.wiki;
        delete raw.photo;
        delete raw.wikipedia;
        writeJsonAtomic(area.file, raw);
      }
    }
  }

  for (const idx of listIndexFiles(areasDir)) {
    const raw = readJson(idx.file);
    if (!Array.isArray(raw)) continue;
    let dirty = false;
    for (const entry of raw) {
      if (entry && postcodeIsWrong(idx.country, entry.postcode)) {
        postcodeSlugs.push(`${idx.country}/${idx.state}/${entry.slug}`);
        if (apply) {
          entry.postcode = null;
          dirty = true;
        }
      }
    }
    if (apply && dirty) writeJsonAtomic(idx.file, raw);
  }

  return {
    summarySlugs,
    postcodeSlugs,
    summaryTotal: summarySlugs.length,
    postcodeTotal: postcodeSlugs.length,
    applied: apply,
  };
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
      'Re-check stored area summaries and postcodes and clear the wrong ones.',
      '',
      'Usage:',
      '  node scripts/areas/revalidate.js --dry-run',
      '  node scripts/areas/revalidate.js --apply',
      '',
      `  --areas <dir>    area JSON tree   (default ${DEFAULTS.areas})`,
      `  --report <file>  report file      (default ${DEFAULTS.report})`,
      '  --apply          clear wrong fields (default is a dry run)',
      `  --limit <n>      slugs listed per category (default ${DEFAULTS.listLimit})`,
      '',
    ].join('\n')
  );
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { printHelp(); return { help: true }; }

  const areasDir = path.resolve(ROOT, args.areas || DEFAULTS.areas);
  const reportFile = path.resolve(ROOT, args.report || DEFAULTS.report);
  const apply = Boolean(args.apply);
  const listLimit = args.limit ? Math.max(1, parseInt(args.limit, 10)) : DEFAULTS.listLimit;

  if (!fs.existsSync(areasDir)) {
    throw new Error(`Area tree not found: ${areasDir}`);
  }

  log(`start areas=${areasDir}${apply ? ' apply' : ' dry-run'}`);
  const result = revalidateAreas({ areasDir, apply });

  log(`summaries to clear: ${result.summaryTotal}; postcodes to clear: ${result.postcodeTotal}`);
  for (const slug of result.summarySlugs.slice(0, listLimit)) log(`  summary ${slug}`);
  for (const slug of result.postcodeSlugs.slice(0, listLimit)) log(`  postcode ${slug}`);

  if (apply) {
    const lines = [
      `Cleared by scripts/areas/revalidate.js at ${new Date().toISOString()}`,
      `Area tree: ${areasDir}`,
      '',
      `Summaries cleared (${result.summaryTotal}):`,
      ...result.summarySlugs,
      '',
      `Postcodes cleared (${result.postcodeTotal}):`,
      ...result.postcodeSlugs,
      '',
    ];
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, `${lines.join('\n')}\n`);
    log(`wrote report: ${reportFile}`);
  } else {
    log('dry-run: nothing was written. Re-run with --apply to clear the wrong fields.');
  }

  return result;
}

if (require.main === module) {
  try {
    main();
    process.exit(0);
  } catch (err) {
    console.error(TAG, 'failed:', err.message);
    process.exit(1);
  }
}

module.exports = {
  main,
  parseArgs,
  summaryIsWrong,
  postcodeIsWrong,
  listAreaFiles,
  listIndexFiles,
  revalidateAreas,
  DEFAULTS,
};
