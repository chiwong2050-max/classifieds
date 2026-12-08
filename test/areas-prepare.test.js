'use strict';

/**
 * Area-sources PREPARE step (`scripts/areas/prepare.js`).
 *
 * The prepare step reads the live caches on the data host (a Wikipedia/Commons
 * SQLite cache, Australia Post locality CSVs, town TSVs, OSM extracts, ...) and
 * writes the tidy `--sources` tree that `scripts/areas/build.js` consumes.
 *
 * These tests use tiny fixture stand-ins only - a locality CSV, a town TSV, a
 * place-name TSV and throwaway SQLite DBs built in the temp dir - so there is
 * no real PBF, no osmium and no network. They prove the fixes found on the live
 * data host:
 *   - the live caches carry NO header row, so each known cache has a built-in
 *     column map (with a `--<role>-cols` override) and only an *unknown* file
 *     falls back to header detection;
 *   - a place-name file with no type column defaults every row to "place";
 *   - the ~1.2 GB wiki cache is read by key (en/ex/pop/py/img + ph/file,data),
 *     never full-scanned;
 *   - `--country` / `--state` scope the places; a cheap pre-rank plus ONE
 *     batched population join pick the biggest towns before `--limit`;
 *   - a missing place list fails loudly instead of walking the whole cache;
 *   - `--max-seconds` and per-10,000-row progress logs bound a run;
 *   - the directory listings are optional/pluggable (a MySQL DSN from an env
 *     file) and skipped with a log line when none is configured.
 *   - unique vs shared coordinates (a postcode centroid is never a distance);
 *   - the prepared tree is schema-valid (it round-trips through the real loader).
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-prepare-'));
const FIX = path.resolve(__dirname, 'fixtures/areas-prepare');

// --- Isolate the app from real data ----------------------------------------
process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = path.join(TMP, 'areas-out');
process.env.SESSION_SECRET = 'test-secret';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.AREA_PAGES_ENABLED;

const prepare = require('../scripts/areas/prepare');
const build = require('../scripts/areas/build');
const areas = require('../src/config/areas');

/** Run `fn` while capturing everything logged to the console. */
function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return logs;
}

/** Await `fn` while capturing everything logged to the console. */
async function captureLogsAsync(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return logs;
}

/** A tiny `wd.sqlite`-shaped stand-in: `en` (extracts), `ph` (photos), `it`. */
function makeWikiDb() {
  const file = path.join(TMP, 'wd.sqlite');
  fs.rmSync(file, { force: true }); // fresh cache each call
  const db = new Database(file);
  db.exec('CREATE TABLE en (slug TEXT, title TEXT, extract TEXT, url TEXT)');
  db.exec('CREATE TABLE ph (slug TEXT, file TEXT, author TEXT, licence TEXT)');
  db.exec('CREATE TABLE it (slug TEXT, extract TEXT)');
  const en = db.prepare('INSERT INTO en VALUES (?,?,?,?)');
  en.run(
    'newcastle',
    'Newcastle, New South Wales',
    'Newcastle, also known as Greater Newcastle, is the second-most-populous metropolitan area of New South Wales, Australia, and the hub of the Lower Hunter region.',
    'https://en.wikipedia.org/wiki/Newcastle,_New_South_Wales'
  );
  en.run(
    'maitland',
    'Maitland, New South Wales',
    'Maitland is a city in the Lower Hunter region of New South Wales, Australia, on the banks of the Hunter River.',
    'https://en.wikipedia.org/wiki/Maitland,_New_South_Wales'
  );
  en.run(
    'cessnock',
    'Cessnock, New South Wales',
    'Cessnock is a city in the Hunter Region of New South Wales, Australia, in the City of Cessnock local government area.',
    'https://en.wikipedia.org/wiki/Cessnock,_New_South_Wales'
  );
  const ph = db.prepare('INSERT INTO ph VALUES (?,?,?,?)');
  ph.run('newcastle', 'The_Custom_House,_Newcastle.jpg', 'Hugh Llewelyn', 'CC BY-SA 2.0');
  ph.run('maitland', 'Maitland_Town_Hall.jpg', 'Example Author', 'CC BY-SA 4.0');
  // Out-of-scope row: its slug is not in the place list, so it is ignored.
  db.prepare('INSERT INTO it VALUES (?,?)').run(
    'melbourne',
    'Melbourne is the capital of the Australian state of Victoria.'
  );
  db.close();
  return file;
}

/**
 * A cache in the *real* data-host schema: `en(title, ex, pop, py, img)` and
 * `ph(file, data)`, plus an `it` table that must never be scanned by default.
 */
function makeRealWikiDb() {
  const file = path.join(TMP, 'wd-real.sqlite');
  fs.rmSync(file, { force: true });
  const db = new Database(file);
  db.exec('CREATE TABLE en (title TEXT, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
  db.exec('CREATE TABLE ph (file TEXT, data TEXT)');
  db.exec('CREATE TABLE it (title TEXT, ex TEXT)');
  const en = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
  en.run(
    'Newcastle, New South Wales',
    'Newcastle is the hub of the Lower Hunter region of New South Wales.',
    322278,
    2021,
    'The_Custom_House,_Newcastle.jpg'
  );
  en.run('Maitland, New South Wales', 'Maitland sits on the banks of the Hunter River.', 90000, 2021, null);
  db.prepare('INSERT INTO ph VALUES (?,?)').run('The_Custom_House,_Newcastle.jpg', 'CC BY-SA 3.0');
  db.prepare('INSERT INTO it VALUES (?,?)').run('Newcastle', 'Newcastle (in Italian)');
  db.close();
  return file;
}

const FIXTURE_ARGS = (extra = []) => [
  '--country', 'au', '--state', 'nsw',
  // The live caches carry NO header row, so the column order is supplied.
  '--suburbs', path.join(FIX, 'ap_suburbs.csv'),
  '--suburbs-cols', 'name,state,postcode,lga',
  '--towns', path.join(FIX, 'towns.tsv'),
  '--places-file', path.join(FIX, 'places.tsv'),
  '--places-cols', 'slug,name',
  '--wiki-db', makeWikiDb(),
  ...extra,
];

test('area prepare step', async (t) => {
  await t.test('placesFromGeoJson: named features only, OSM ids become URLs', () => {
    const doc = {
      features: [
        { properties: { '@id': 'n123', name: 'Rosalind Park', leisure: 'park' } },
        { properties: { '@id': 'w9', name: 'Bendigo Library', amenity: 'library' } },
        { properties: { '@id': 'n5', amenity: 'park' } }, // unnamed -> dropped
        { properties: { '@id': 'n6', name: 'Mystery' } }, // no type -> dropped
      ],
    };
    const places = prepare.placesFromGeoJson(doc);
    assert.equal(places.length, 2);
    assert.deepEqual(places[0], {
      name: 'Rosalind Park',
      type: 'park',
      osmUrl: 'https://www.openstreetmap.org/node/123',
    });
    assert.equal(places[1].osmUrl, 'https://www.openstreetmap.org/way/9');
  });

  await t.test('computeUniqueCoords: shared point is never unique', () => {
    const rows = [
      { slug: 'a', name: 'A', lat: -32.93, lon: 151.75 },
      { slug: 'b', name: 'B', lat: -32.73, lon: 151.55 },
      { slug: 'c', name: 'C', lat: -32.83, lon: 151.35 },
      { slug: 'd', name: 'D', lat: -32.83, lon: 151.35 },
    ];
    const flagged = prepare.computeUniqueCoords(rows);
    const bySlug = new Map(flagged.map((r) => [r.slug, r.unique]));
    assert.equal(bySlug.get('a'), true);
    assert.equal(bySlug.get('b'), true);
    assert.equal(bySlug.get('c'), false, 'a shared centroid is not unique');
    assert.equal(bySlug.get('d'), false);
  });

  await t.test('known caches use a built-in column map; unknown files fall back to headers', () => {
    assert.deepEqual(prepare.resolveColumns({ file: '/root/ap_suburbs.csv' }), {
      headerless: true,
      cols: 'name,state,postcode,lat,lon',
    });
    assert.deepEqual(prepare.resolveColumns({ file: '/root/as-wiki/towns.tsv' }), {
      headerless: true,
      cols: 'id,name,state,lat,lon',
    });
    assert.deepEqual(prepare.resolveColumns({ file: '/root/aw-wiki/places.tsv' }), {
      headerless: true,
      cols: 'name',
    });
    // A different file name is not known -> header detection.
    assert.deepEqual(prepare.resolveColumns({ file: tempFile('mystery.csv', '') }), {
      headerless: false,
      cols: null,
    });
    // A CLI/env override always wins and forces positional reading.
    assert.deepEqual(prepare.resolveColumns({ file: '/root/ap_suburbs.csv', explicit: 'a,b,c' }), {
      headerless: true,
      cols: 'a,b,c',
    });
  });

  await t.test('readSuburbs reads a header-less cache and a header-ed unknown file', () => {
    const headerless = tempFile(
      'ap_suburbs.csv',
      'Newcastle,NSW,2300,City of Newcastle\nMaitland,NSW,2320,City of Maitland\n'
    );
    const rows = prepare.readSuburbs(headerless, {
      country: 'au',
      state: 'nsw',
      cols: 'name,state,postcode,lga',
    });
    assert.deepEqual(rows.map((r) => r.slug), ['newcastle', 'maitland']);
    assert.equal(rows[0].lga, 'City of Newcastle');

    // An unknown file name still works via header detection.
    const headed = tempFile('other-localities.csv', 'Locality,State,Postcode\nNewcastle,NSW,2300\n');
    const detected = prepare.readSuburbs(headed, { country: 'au', state: 'nsw' });
    assert.equal(detected.length, 1);
    assert.equal(detected[0].slug, 'newcastle');
    assert.equal(detected[0].postcode, '2300');
  });

  await t.test('readSuburbs fails clearly when the place list cannot be read', async () => {
    assert.throws(
      () => prepare.readSuburbs(path.join(TMP, 'nope.csv'), { country: 'au' }),
      /refusing to fall back/
    );
    // The run fails rather than falling back to walking the whole wiki cache.
    await assert.rejects(
      prepare.main(['--country', 'au', '--state', 'nsw', '--suburbs', path.join(TMP, 'nope.csv'), '--dry-run']),
      /refusing to fall back/
    );
  });

  await t.test('readPlaceNames defaults a missing type column to "place"', () => {
    const file = tempFile('places.tsv', 'newcastle\tNewcastle Museum\nnewcastle\tForeshore Park\n');
    const out = prepare.readPlaceNames(file, {
      entries: [{ slug: 'newcastle', name: 'Newcastle' }],
      cols: 'slug,name',
    });
    assert.equal(out.newcastle.length, 2, 'the file is not skipped for want of a type');
    assert.deepEqual(out.newcastle.map((p) => p.type), ['place', 'place']);
    assert.deepEqual(out.newcastle.map((p) => p.name), ['Newcastle Museum', 'Foreshore Park']);
  });

  await t.test('readWikiDb reads the real en(ex,pop,py,img)/ph(file,data) schema by title', () => {
    const { wiki, coords } = prepare.readWikiDb(makeRealWikiDb(), {
      tables: ['en', 'ph'],
      entries: [
        { slug: 'newcastle', name: 'Newcastle' },
        { slug: 'maitland', name: 'Maitland' },
      ],
    });
    // Matched by a strict "Newcastle," title prefix - never a table scan.
    assert.ok(wiki.newcastle.extract.includes('Hunter'));
    assert.equal(wiki.newcastle.file, 'The_Custom_House,_Newcastle.jpg');
    assert.equal(wiki.newcastle.licence, 'CC BY-SA 3.0');
    assert.deepEqual(wiki.newcastle.population, {
      value: 322278,
      year: 2021,
      source: 'Wikipedia',
      sourceUrl: null,
    });
    assert.ok(wiki.maitland.extract.includes('Hunter'));
    assert.equal(wiki.maitland.file, undefined, 'no img -> no photo');
    assert.equal(coords.size, 0);
  });

  await t.test('the time budget stops a run instead of running silently', () => {
    const spent = new prepare.Deadline(1);
    spent.start = Date.now() - 5000; // pretend we already used 5s of a 1s budget
    assert.equal(spent.expired, true);
    assert.throws(() => spent.guard(), prepare.TimeBudgetError);

    const unlimited = new prepare.Deadline(0); // 0 disables the budget
    assert.equal(unlimited.expired, false);
    unlimited.guard(); // never throws

    assert.equal(prepare.DEFAULTS.maxSeconds, 300);
    assert.equal(prepare.DEFAULTS.progressEvery, 10000);
  });

  await t.test('progress is logged every N rows', () => {
    const lines = [];
    for (let i = 0; i < 25; i += 1) lines.push(`Place${i},NSW,2000`);
    const file = tempFile('ap_suburbs.csv', `${lines.join('\n')}\n`);
    const logs = captureLogs(() =>
      prepare.readSuburbs(file, { country: 'au', state: 'nsw', cols: 'name,state,postcode', progressEvery: 10 })
    );
    assert.ok(logs.some((l) => l.includes('read 10 row(s)')));
    assert.ok(logs.some((l) => l.includes('read 20 row(s)')));
  });

  await t.test('the listings source is optional and pluggable', async () => {
    // DSN parsing: mysql only, credentials decoded.
    assert.deepEqual(prepare.parseMysqlDsn('mysql://user:p%40ss@db.internal:3307/directory'), {
      host: 'db.internal',
      port: '3307',
      user: 'user',
      password: 'p@ss',
      database: 'directory',
    });
    assert.equal(prepare.parseMysqlDsn('postgres://x'), null);
    assert.equal(prepare.parseMysqlDsn('not a url'), null);

    // A stubbed runner proves a state-scoped SELECT and category filtering.
    const envFile = tempFile('listings.env', '# listings\nLISTINGS_DSN="mysql://u:p@localhost/db"\n');
    const calls = [];
    const run = (cfg, sql) => {
      calls.push({ cfg, sql });
      return [
        'name\tcategory\tsuburb\tstate\tlat\tlon\turl',
        'Hunter Cafe\tcafe\tNewcastle\tnsw\t\t\thttps://x.example/hunter',
        "Roy's Casino\tcasino\tNewcastle\tnsw\t\t\thttps://x.example/casino",
        '',
      ].join('\n');
    };
    const out = prepare.readListings({
      envFile,
      table: 'listings',
      state: 'nsw',
      entries: [{ slug: 'newcastle', name: 'Newcastle' }],
      run,
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /SELECT name, category, suburb, state, lat, lon, url FROM `listings`/);
    assert.match(calls[0].sql, /LOWER\(state\) = 'nsw'/);
    assert.equal(calls[0].cfg.password, 'p', 'the password never rides on argv');
    assert.equal(out.newcastle.length, 1, 'the denied category (casino) is dropped');
    assert.equal(out.newcastle[0].name, 'Hunter Cafe');

    // With no source configured the run skips listings with a clear log line.
    const logs = await captureLogsAsync(() =>
      prepare.main(FIXTURE_ARGS(['--dry-run', '--out', path.join(TMP, 'listings-dry')]))
    );
    assert.ok(logs.some((l) => l.includes('skipping listings')), 'a clear skip line is logged');
  });

  await t.test('scopes country/state BEFORE the wiki lookup, then ranks before --limit', async () => {
    const outDir = path.join(TMP, 'scope-dry');
    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main(FIXTURE_ARGS(['--limit', '2', '--dry-run', '--out', outDir]));
    });
    assert.equal(result.sources.areas.length, 2, 'the limit is applied to the ranked list');
    assert.deepEqual(
      result.sources.areas.map((a) => a.slug),
      ['newcastle', 'maitland']
    );
    // The candidates are pre-ranked, then only that head is given ONE batched
    // population join; the full wiki rows are read back for the chosen two.
    assert.ok(
      logs.some((l) => l.includes('rank pool: 5 of 5 candidate(s)')),
      'only the pre-ranked head of the scope is looked up'
    );
    assert.ok(
      logs.some((l) => l.includes('wiki-batch:') && l.includes('3 matched')),
      'the population lookup is a single batched join'
    );
    assert.ok(
      logs.some((l) => l.includes('wiki: matched 2 of 2 place(s) in scope')),
      'the full wiki rows are read for the chosen places only (never a full scan)'
    );
    assert.deepEqual(Object.keys(result.sources.wiki).sort(), ['maitland', 'newcastle']);
  });

  await t.test('rankPlaces orders by population, then town, then wiki', () => {
    const rows = [
      { slug: 'stkilda', name: 'St Kilda' }, // wiki only
      { slug: 'smalltown', name: 'Smalltown' }, // real town, no population
      { slug: 'geelong', name: 'Geelong' }, // population + town
      { slug: 'melbourne', name: 'Melbourne' }, // biggest population
    ];
    const ranked = prepare.rankPlaces(rows, {
      pop: new Map([
        ['melbourne', 5000000],
        ['geelong', 280000],
      ]),
      towns: new Set(['melbourne', 'geelong', 'smalltown']),
      extract: new Set(['melbourne', 'geelong', 'stkilda']),
    });
    assert.deepEqual(
      ranked.map((r) => r.slug),
      ['melbourne', 'geelong', 'smalltown', 'stkilda'],
      'population, then real town, then a wiki extract'
    );
    assert.equal(ranked[0].rankReason, 'pop=5000000, town, wiki');
    assert.equal(ranked[2].rankReason, 'town');
    assert.equal(ranked[3].rankReason, 'wiki');

    // Stable: with nothing to separate them, file order is kept.
    const tied = prepare.rankPlaces([{ slug: 'b', name: 'B' }, { slug: 'a', name: 'A' }]);
    assert.deepEqual(tied.map((r) => r.slug), ['b', 'a']);
    assert.equal(tied[0].rankReason, 'suburb');
  });

  await t.test('ranking beats file order inside collect (a late big town wins --limit)', async () => {
    // Only Sydney (last in the file) has a population, so ranking must pull it
    // to the front; without ranking, --limit 1 would pick Newcastle.
    const file = path.join(TMP, 'wd-rank.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    db.prepare('INSERT INTO en VALUES (?,?,?,?,?)').run(
      'Sydney, New South Wales',
      'Sydney is the capital of New South Wales and the most populous city in Australia.',
      5300000,
      2021,
      null
    );
    db.close();

    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main(
        FIXTURE_ARGS(['--wiki-db', file, '--limit', '1', '--dry-run', '--out', path.join(TMP, 'rank-dry')])
      );
    });
    assert.deepEqual(result.sources.areas.map((a) => a.slug), ['sydney']);
    assert.ok(logs.some((l) => l.includes('pop=5300000')), 'the rank reason is logged in dry-run');
    assert.ok(
      logs.some((l) => l.includes('title=Sydney, New South Wales')),
      'dry-run shows which wiki title matched'
    );
  });

  await t.test('lookupWikiBatch reads populations in ONE join and never writes to the cache', () => {
    const file = path.join(TMP, 'wd-batch.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    ins.run('Melbourne', 'Melbourne is the capital of Victoria.', 5000000, 2021, null);
    ins.run('Geelong, Victoria', 'Geelong is a port city in Victoria.', 280000, 2021, null);
    ins.run('Ballarat, Victoria', 'Ballarat is a city in Victoria.', 110000, 2021, null);
    ins.run('Somewhere Else, Victoria', 'Not a candidate.', 999, 2021, null);
    db.close();

    const { pop, extract } = prepare.lookupWikiBatch(file, {
      entries: [
        { slug: 'melbourne', name: 'Melbourne' },
        { slug: 'geelong', name: 'Geelong' },
        { slug: 'ballarat', name: 'Ballarat' },
        { slug: 'bendigo', name: 'Bendigo' }, // no cache row
      ],
      stateFull: 'Victoria',
    });
    assert.equal(pop.get('melbourne'), 5000000, 'a bare title matches by name');
    assert.equal(pop.get('geelong'), 280000, 'a "Name, State" title matches the variant');
    assert.equal(pop.get('ballarat'), 110000);
    assert.equal(pop.has('bendigo'), false, 'a missing row is never invented');
    assert.equal(pop.has('somewhere-else'), false, 'only candidates are looked up');
    assert.ok(extract.has('geelong'), 'the extract doubles as the ranking tie-break');

    // The batch stages its titles in a TEMP table only; the cache file itself
    // is untouched and gains no index or table.
    const check = new Database(file, { readonly: true });
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    check.close();
    assert.deepEqual(tables, ['en'], 'the batched join never writes to wd.sqlite');
  });

  await t.test('a same-name overseas city is rejected (its page is not our place)', () => {
    const file = path.join(TMP, 'wd-overseas.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    // The US Brooklyn: no state mention, no coordinates, a huge population.
    ins.run('Brooklyn', 'Brooklyn is a borough of New York City in the United States.', 2700000, 2021, null);
    db.close();

    const { pop, extract, title } = prepare.lookupWikiBatch(file, {
      entries: [{ slug: 'brooklyn', name: 'Brooklyn' }],
      stateFull: 'Victoria',
      country: 'au',
      state: 'vic',
    });
    assert.equal(pop.has('brooklyn'), false, 'a wrong-page population is never taken');
    assert.equal(extract.has('brooklyn'), false, 'the wrong page is not even a wiki match');
    assert.equal(title.has('brooklyn'), false, 'no title is matched');
  });

  await t.test('the disambiguated "Name, State" title wins over the bare title', () => {
    const file = path.join(TMP, 'wd-disambig.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    ins.run('Brooklyn', 'Brooklyn is a borough of New York City.', 2700000, 2021, null);
    ins.run('Brooklyn, Victoria', 'Brooklyn is a suburb of Melbourne in Victoria.', 1900, 2021, null);
    db.close();

    const { pop, title } = prepare.lookupWikiBatch(file, {
      entries: [{ slug: 'brooklyn', name: 'Brooklyn' }],
      stateFull: 'Victoria',
      country: 'au',
      state: 'vic',
    });
    assert.equal(title.get('brooklyn'), 'Brooklyn, Victoria', 'the state-specific page is used');
    assert.equal(pop.get('brooklyn'), 1900, 'the big bare-title population is ignored');
  });

  await t.test('a bare title is accepted only within ~50 km (coordinate check)', () => {
    const file = path.join(TMP, 'wd-coords.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT, lat REAL, lon REAL)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?,?,?)');
    // Same kind of extract, no state mention: only the coordinates separate them.
    ins.run('Hamilton', 'Hamilton is a locality.', 1000, 2021, null, -37.79, 144.95); // near Melbourne
    ins.run('Kingston', 'Kingston is a locality.', 9000, 2021, null, -33.86, 151.21); // Sydney, ~700 km away
    db.close();

    const { pop } = prepare.lookupWikiBatch(file, {
      entries: [
        { slug: 'hamilton', name: 'Hamilton', lat: -37.81, lon: 144.91 }, // Melbourne area
        { slug: 'kingston', name: 'Kingston', lat: -37.81, lon: 144.91 },
      ],
      stateFull: 'Victoria',
      country: 'au',
      state: 'vic',
    });
    assert.equal(pop.get('hamilton'), 1000, 'the row within 50 km is accepted');
    assert.equal(pop.has('kingston'), false, 'the far row is not within 50 km');
  });

  await t.test('a population bigger than the whole state is rejected', () => {
    const file = path.join(TMP, 'wd-cap.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    ins.run('Melbourne, Victoria', 'Melbourne is the capital of Victoria.', 9000000, 2021, null);
    ins.run('Ballarat, Victoria', 'Ballarat is a city in Victoria.', 110000, 2021, null);
    db.close();

    const { pop, title } = prepare.lookupWikiBatch(file, {
      entries: [
        { slug: 'melbourne', name: 'Melbourne' },
        { slug: 'ballarat', name: 'Ballarat' },
      ],
      stateFull: 'Victoria',
      country: 'au',
      state: 'vic',
    });
    assert.equal(pop.has('melbourne'), false, 'a value bigger than VIC (~7M) is not a town');
    assert.equal(pop.get('ballarat'), 110000, 'a plausible value is kept');
    assert.equal(title.get('melbourne'), 'Melbourne, Victoria', 'the page is still noted, just not its population');
  });

  await t.test('--rank-pool bounds the population lookup (a big town past the pool cannot win)', async () => {
    const file = path.join(TMP, 'wd-pool.sqlite');
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    ins.run('Newcastle, New South Wales', 'Newcastle.', 100, 2021, null);
    ins.run('Maitland, New South Wales', 'Maitland.', 200, 2021, null);
    ins.run('Sydney, New South Wales', 'Sydney.', 5300000, 2021, null);
    db.close();

    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main(
        FIXTURE_ARGS([
          '--wiki-db', file, '--rank-pool', '2', '--limit', '1',
          '--dry-run', '--out', path.join(TMP, 'pool-dry'),
        ])
      );
    });
    assert.ok(
      logs.some((l) => l.includes('rank pool: 2 of 5 candidate(s)')),
      'only the top of the pre-ranked list is looked up'
    );
    // Sydney has the biggest population but is last in file order, past the
    // pool, so it never gets a lookup and cannot win; Maitland is the bigger
    // of the two towns that were actually looked up.
    assert.deepEqual(result.sources.areas.map((a) => a.slug), ['maitland']);
  });

  await t.test('a big city missing from towns.tsv is still ranked (base-name town)', async () => {
    const suburbs = tempFile(
      'ap_suburbs.csv',
      'Point Cook,VIC,3030,Wyndham\n' +
        'Craigieburn,VIC,3064,Hume\n' +
        'Tarneit,VIC,3029,Wyndham\n' +
        'Ballarat,VIC,3350,City of Ballarat\n'
    );
    // `towns.tsv` lists only "Ballarat East": a bare "Ballarat" suburb would sink
    // to the suburb pack and miss the pool - unless the base name counts as a town.
    const towns = tempFile('towns.tsv', '1\tBallarat East\tVIC\t-37.56\t143.87\n');
    const wikiFile = path.join(TMP, 'wd-base.sqlite');
    fs.rmSync(wikiFile, { force: true });
    const db = new Database(wikiFile);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    ins.run('Ballarat, Victoria', 'Ballarat is a city in Victoria.', 116201, 2021, null);
    ins.run('Craigieburn, Victoria', 'Craigieburn is a suburb of Melbourne.', 60000, 2021, null);
    ins.run('Point Cook, Victoria', 'Point Cook is a suburb of Melbourne.', 55000, 2021, null);
    ins.run('Tarneit, Victoria', 'Tarneit is a suburb of Melbourne.', 45000, 2021, null);
    db.close();

    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main([
        '--country', 'au', '--state', 'vic',
        '--suburbs', suburbs, '--suburbs-cols', 'name,state,postcode,lga',
        '--towns', towns,
        '--places-file', path.join(FIX, 'places.tsv'), '--places-cols', 'slug,name',
        '--wiki-db', wikiFile,
        '--rank-pool', '3', '--limit', '3', '--dry-run', '--out', path.join(TMP, 'base-dry'),
      ]);
    });
    const slugs = result.sources.areas.map((a) => a.slug);
    assert.equal(slugs[0], 'ballarat', 'the recovered big city is ranked first');
    assert.ok(slugs.includes('ballarat'), 'Ballarat is not pushed out by the 50-60k suburbs');
    assert.ok(
      logs.some((l) => l.includes('title=Ballarat, Victoria pop=116,201')),
      'dry-run shows the matched title and its population'
    );
  });

  await t.test('skipNonPlaces runs BEFORE ranking (a junk name cannot take a slot)', async () => {
    const suburbs = tempFile(
      'ap_suburbs.csv',
      'Melbourne Central,VIC,3000,City of Melbourne\nMelbourne,VIC,3000,City of Melbourne\n'
    );
    const towns = tempFile('towns.tsv', '1\tMelbourne\tVIC\t-37.8136\t144.9631\n');
    const wikiFile = path.join(TMP, 'wd-skip.sqlite');
    fs.rmSync(wikiFile, { force: true });
    const db = new Database(wikiFile);
    db.exec('CREATE TABLE en (title TEXT PRIMARY KEY, ex TEXT, pop INTEGER, py INTEGER, img TEXT)');
    db.exec('CREATE TABLE ph (file TEXT, data TEXT)');
    const ins = db.prepare('INSERT INTO en VALUES (?,?,?,?,?)');
    // The junk name has the biggest population, so if the skip ran *after* the
    // rank it would win --limit 1; skipping first drops it before it is ranked.
    ins.run('Melbourne Central, Victoria', 'A shopping centre.', 9999999, 2021, null);
    ins.run('Melbourne, Victoria', 'Melbourne is the capital of Victoria.', 5000000, 2021, null);
    db.close();

    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main([
        '--country', 'au', '--state', 'vic',
        '--suburbs', suburbs, '--suburbs-cols', 'name,state,postcode,lga',
        '--towns', towns,
        '--places-file', path.join(FIX, 'places.tsv'), '--places-cols', 'slug,name',
        '--wiki-db', wikiFile,
        '--limit', '1', '--dry-run', '--out', path.join(TMP, 'skip-dry'),
      ]);
    });
    assert.ok(
      logs.some((l) => l.includes('skip non-place: "Melbourne Central"')),
      'the junk name is skipped first'
    );
    assert.deepEqual(
      result.sources.areas.map((a) => a.slug),
      ['melbourne'],
      'the junk never reaches the rank, so it cannot take the slot'
    );
  });

  await t.test('skipNonPlaces drops postcode-only, PO-Box and deny-word rows', () => {
    const rows = [
      { name: 'Melbourne', slug: 'melbourne', state: 'vic', postcode: '3000' },
      { name: 'World Trade Centre', slug: 'world-trade-centre', state: 'vic', postcode: '3000' },
      { name: 'St Kilda', slug: 'st-kilda', state: 'vic', postcode: '3004' },
      { name: 'St Kilda Road Central', slug: 'st-kilda-road-central', state: 'vic', postcode: '3004' },
      { name: 'PO Box 12', slug: 'po-box-12', state: 'vic', postcode: '3000' },
      { name: '2000', slug: '2000', state: 'vic', postcode: '2000' },
      { name: 'Lonely Centre', slug: 'lonely-centre', state: 'vic', postcode: '9999' },
    ];
    let kept;
    captureLogs(() => {
      kept = prepare.skipNonPlaces(rows);
    });
    assert.deepEqual(
      kept.map((r) => r.name),
      ['Melbourne', 'St Kilda', 'Lonely Centre'],
      'deny words are skipped only when they share a postcode with a real suburb'
    );

    // --places-deny extends the built-in list.
    const denied = prepare.skipNonPlaces(
      [
        { name: 'Melbourne', postcode: '3000' },
        { name: 'Marvel Stadium', postcode: '3000' },
      ],
      { deny: ['stadium'] }
    );
    assert.deepEqual(denied.map((r) => r.name), ['Melbourne']);

    // --places-allow overrides the deny-list.
    const allowed = prepare.skipNonPlaces(
      [
        { name: 'Melbourne', postcode: '3000' },
        { name: 'Melbourne Central', postcode: '3000' },
      ],
      { allow: ['central'] }
    );
    assert.deepEqual(allowed.map((r) => r.name), ['Melbourne', 'Melbourne Central']);
  });

  await t.test('mergePlaces merges same name+state nearby, keeps other states', () => {
    const rows = [
      { name: 'Richmond', slug: 'richmond', state: 'nsw', lat: -33.6, lon: 150.7, lga: 'Hawkesbury' },
      { name: 'Richmond', slug: 'richmond', state: 'vic', lat: -37.8, lon: 145.0, lga: 'Yarra' },
      { name: 'Cessnock', slug: 'cessnock', state: 'nsw', lat: -32.83, lon: 151.35, postcode: '2325' },
      { name: 'Cessnock', slug: 'cessnock', state: 'nsw', lat: -32.835, lon: 151.355, postcode: '2326' },
    ];
    const merged = prepare.mergePlaces(rows);
    assert.equal(merged.length, 3, 'the nearby Cessnock rows merge; the two Richmonds stay');
    assert.deepEqual(
      merged.map((r) => `${r.slug}/${r.state}`),
      ['richmond/nsw', 'richmond/vic', 'cessnock/nsw']
    );
    assert.equal(merged[2].postcode, '2325', 'the first row wins for a scalar field');

    // Same name + same state but far apart: keep the first, log the drop.
    let dropped;
    captureLogs(() => {
      dropped = prepare.mergePlaces([
        { name: 'Springfield', slug: 'springfield', state: 'qld', lat: -27.6, lon: 152.9, lga: 'Ipswich' },
        { name: 'Springfield', slug: 'springfield', state: 'qld', lat: -19.3, lon: 146.8, lga: 'Townsville' },
      ]);
    });
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].lga, 'Ipswich');
  });

  await t.test('--places forces an exact list in the given order', async () => {
    const outDir = path.join(TMP, 'forced-dry');
    let result;
    const logs = await captureLogsAsync(async () => {
      result = await prepare.main(FIXTURE_ARGS(['--places', 'Sydney,Maitland', '--dry-run', '--out', outDir]));
    });
    assert.deepEqual(
      result.sources.areas.map((a) => a.slug),
      ['sydney', 'maitland'],
      'the forced order is preserved (no ranking)'
    );
    assert.ok(logs.some((l) => l.includes('forced exact list')), 'the forced list is logged');
    assert.ok(logs.some((l) => l.includes('[forced]')), 'each chosen place shows "forced" as its reason');
  });

  await t.test('dry-run computes the tree but writes nothing', async () => {
    const outDir = path.join(TMP, 'prepare-dry');
    const result = await prepare.main(FIXTURE_ARGS(['--dry-run', '--out', outDir]));
    assert.ok(result.dryRun, 'dry-run mode is reported');
    assert.equal(fs.existsSync(outDir), false, 'nothing is written');
    assert.deepEqual(
      result.sources.areas.map((a) => a.slug).sort(),
      ['cessnock', 'kearsley', 'maitland', 'newcastle', 'sydney']
    );
    assert.equal(result.sources.areas.find((a) => a.slug === 'newcastle').lga, 'City of Newcastle');
  });

  await t.test('writes a schema-valid sources tree, unique vs shared coordinates', async () => {
    const outDir = path.join(TMP, 'areas-src');
    const result = await prepare.main(FIXTURE_ARGS(['--out', outDir]));
    assert.ok(result.written.length >= 3, 'areas.csv, wiki.json, towns.tsv are written');

    for (const name of ['areas.csv', 'wiki.json', 'towns.tsv', 'places.json']) {
      assert.ok(fs.existsSync(path.join(outDir, name)), `${name} exists`);
    }

    // areas.csv is exactly the place list the builder expects.
    const csv = fs.readFileSync(path.join(outDir, 'areas.csv'), 'utf8').trim().split('\n');
    assert.equal(csv[0], 'name,state,country,lga,county,slug,postcode');
    assert.equal(csv.length, 6, 'header + five places');
    assert.ok(csv.some((line) => line.startsWith('Newcastle,nsw,au,City of Newcastle,')));

    // towns.tsv: unique only where the coordinate is genuinely unique.
    const rows = fs
      .readFileSync(path.join(outDir, 'towns.tsv'), 'utf8')
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const [slug, , lat, lon, unique] = line.split('\t');
        return { slug, lat, lon, unique };
      });
    const bySlug = new Map(rows.map((r) => [r.slug, r]));
    assert.equal(bySlug.get('newcastle').unique, 'true');
    assert.equal(bySlug.get('maitland').unique, 'true');
    assert.equal(bySlug.get('cessnock').unique, 'false', 'shares a point with Kearsley');
    assert.equal(bySlug.get('kearsley').unique, 'false');
    assert.equal(bySlug.get('cessnock').lat, bySlug.get('kearsley').lat);

    // wiki.json: a place with no cache row is simply absent (skipped, not faked).
    const wiki = JSON.parse(fs.readFileSync(path.join(outDir, 'wiki.json'), 'utf8'));
    assert.ok(wiki.newcastle.extract.length > 20);
    assert.equal(wiki.newcastle.file, 'The_Custom_House,_Newcastle.jpg');
    assert.equal(wiki.newcastle.author, 'Hugh Llewelyn');
    assert.ok(wiki.cessnock.extract.length > 20);
    assert.equal(wiki.cessnock.file, undefined, 'no Commons file -> no photo');
    assert.equal(wiki.kearsley, undefined, 'no cache row -> skipped missing wiki');
    assert.equal(wiki.sydney, undefined, 'no cache row -> skipped missing wiki');

    // places.json: the type-less place-name file defaults every row to "place".
    const places = JSON.parse(fs.readFileSync(path.join(outDir, 'places.json'), 'utf8'));
    assert.equal(places.newcastle.length, 2);
    assert.deepEqual(places.newcastle.map((p) => p.type), ['place', 'place']);
  });

  await t.test('a missing wiki cache is skipped without failing', async () => {
    const outDir = path.join(TMP, 'areas-src-nowiki');
    await prepare.main([
      '--country', 'au', '--state', 'nsw',
      '--suburbs', path.join(FIX, 'ap_suburbs.csv'),
      '--suburbs-cols', 'name,state,postcode,lga',
      '--towns', path.join(FIX, 'towns.tsv'),
      '--wiki-db', path.join(TMP, 'does-not-exist.sqlite'),
      '--out', outDir,
    ]);
    const wiki = JSON.parse(fs.readFileSync(path.join(outDir, 'wiki.json'), 'utf8'));
    assert.deepEqual(wiki, {}, 'no wiki cache -> empty wiki.json, never invented');
    assert.ok(fs.existsSync(path.join(outDir, 'towns.tsv')), 'the rest of the tree is still written');
  });

  await t.test('prepared tree builds and loads through the real schema', async () => {
    const srcDir = path.join(TMP, 'areas-src-build');
    await prepare.main(FIXTURE_ARGS(['--out', srcDir]));

    const outDir = path.join(TMP, 'areas-built');
    await build.main(['--sources', srcDir, '--out', outDir, '--country', 'au', '--state', 'nsw']);

    const previous = process.env.AREAS_DIR;
    process.env.AREAS_DIR = outDir;
    try {
      const newcastle = areas.loadArea('au', 'nsw', 'newcastle');
      assert.ok(newcastle, 'prepared+built output loads through areas.js');
      assert.equal(newcastle.name, 'Newcastle');
      assert.equal(newcastle.lga, 'City of Newcastle');
      assert.ok(newcastle.wiki.extract.length > 20);
      assert.match(newcastle.photo.url, /^https:\/\/commons\.wikimedia\.org\//);
      assert.equal(newcastle.places.length, 2);

      // Distances come from unique coordinates only: Maitland is a neighbour,
      // the postcode-centroid pair (Cessnock/Kearsley) is not.
      const neigh = newcastle.nearby.map((n) => n.slug);
      assert.ok(neigh.includes('maitland'));
      assert.equal(neigh.includes('cessnock'), false);
      assert.equal(neigh.includes('kearsley'), false);

      // A place with no wiki row still renders a valid area (empty sections).
      const kearsley = areas.loadArea('au', 'nsw', 'kearsley');
      assert.ok(kearsley, 'kearsley (no wiki) is still a valid area');
      assert.equal(kearsley.wiki, null);
      assert.equal(kearsley.photo, null);
      assert.deepEqual(kearsley.nearby, []);
      assert.equal(areas.isRich(kearsley, 0), false);
    } finally {
      process.env.AREAS_DIR = previous;
    }
  });
});

/** Write a throwaway fixture file into the temp dir; returns its path. */
function tempFile(name, contents) {
  const dir = fs.mkdtempSync(path.join(TMP, 'file-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return file;
}
