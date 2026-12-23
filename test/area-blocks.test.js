'use strict';

/**
 * JOB 2 blocks and the single indexability rule.
 *
 * Covers:
 *   - the ONE indexability rule (config/areas.isIndexable, measured by
 *     utils/areaIndex) - a real Wikipedia summary plus live ads, directory
 *     businesses or rich nearby towns;
 *   - the "At a glance" block (utils/areaInfo.buildAreaInfo): real facts only,
 *     a line with no data is hidden, the block is empty when nothing is known;
 *   - the "Popular right now in {Town}" block and the empty-town fallback;
 *   - the category page: unique title, one-line intro, noindex when it has no
 *     live ads;
 *   - the home page carrying FAQPage schema that matches the visible FAQ;
 *   - a printed count of indexable vs non-indexable areas per country.
 *
 * Everything runs against throwaway directories; no test touches the real
 * database, the tracked fixtures or the network.
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-blocks-'));
const AREAS_TMP = path.join(TMP, 'areas');

// --- Fixtures ---------------------------------------------------------------
function writeArea(country, state, slug, data) {
  const dir = path.join(AREAS_TMP, country, state);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}.json`), JSON.stringify(data));
}

const WIKI = (title) => ({
  extract: `${title} is a town in the local region with a real Wikipedia article.`,
  title,
  url: `https://en.wikipedia.org/wiki/${title}`,
  licence: 'CC BY-SA 4.0',
});
const BUSINESSES = (name) => [
  { name: `${name} Bakery`, category: 'bakery', url: 'https://example.org/a' },
  { name: `${name} Books`, category: 'books', url: 'https://example.org/b' },
  { name: `${name} Motors`, category: 'cars', url: 'https://example.org/c' },
];

// AU: bendigo qualifies via three directory businesses; smalltown is name-only.
writeArea('au', 'vic', 'bendigo', {
  name: 'Bendigo', state: 'vic', country: 'au', lga: 'City of Greater Bendigo',
  wiki: WIKI('Bendigo'),
  population: { value: 99122, year: 2021 },
  nearby: [
    { name: 'Castlemaine', slug: 'castlemaine', km: 38 },
    { name: 'Kyneton', slug: 'kyneton', km: 60 },
    // The same neighbour listed twice: the loader keeps one entry (closest km).
    { name: 'Kyneton', slug: 'kyneton', km: 65 },
  ],
  businesses: BUSINESSES('Bendigo'),
});
writeArea('au', 'vic', 'castlemaine', { name: 'Castlemaine', state: 'vic', country: 'au' });
writeArea('au', 'vic', 'kyneton', { name: 'Kyneton', state: 'vic', country: 'au' });
writeArea('au', 'vic', 'toolleen', { name: 'Toolleen', state: 'vic', country: 'au' });
writeArea('au', 'vic', 'smalltown', { name: 'Smalltown' });
fs.writeFileSync(
  path.join(AREAS_TMP, 'au', 'vic', '_index.json'),
  JSON.stringify([
    { slug: 'bendigo', name: 'Bendigo', population: 99122, postcode: '3550' },
    { slug: 'kyneton', name: 'Kyneton', population: 2000, postcode: '3550' },
    { slug: 'castlemaine', name: 'Castlemaine', population: 1000, postcode: '3550' },
    { slug: 'toolleen', name: 'Toolleen', population: 400, postcode: '3550' },
  ])
);

// US: sacramento qualifies via businesses; tiny has only a summary.
writeArea('us', 'ca', 'sacramento', {
  name: 'Sacramento', state: 'ca', country: 'us', county: 'Sacramento County',
  wiki: WIKI('Sacramento'),
  businesses: BUSINESSES('Sacramento'),
});
writeArea('us', 'ca', 'tiny', { name: 'Tiny', state: 'ca', country: 'us', wiki: WIKI('Tiny') });

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = AREAS_TMP;
process.env.SESSION_SECRET = 'test-secret';
process.env.MAIL_TRANSPORT = 'console';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.AREA_PAGES_ENABLED;
delete process.env.ADS_ENABLED;

const areas = require('../src/config/areas');
const areaIndex = require('../src/utils/areaIndex');
const areaInfo = require('../src/utils/areaInfo');
const { t: i18nT, tp: i18nTp } = require('../src/config/i18n');
const ads = require('../src/db/ads');
const app = require('../src/server');

test('area blocks and the indexability rule', async (t) => {
  // --- The rule -------------------------------------------------------------
  await t.test('isIndexable needs a summary AND a real qualifier', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const smalltown = areas.loadArea('au', 'vic', 'smalltown');
    // No summary at all -> never indexable, whatever the counts.
    assert.equal(areas.isIndexable(smalltown, { liveAds: 10, businesses: 9, richNearbyTowns: 9 }), false);
    // Summary + one of the three qualifiers -> indexable.
    assert.equal(areas.isIndexable(bendigo, { businesses: 3 }), true);
    assert.equal(areas.isIndexable(bendigo, { liveAds: 1 }), true);
    assert.equal(areas.isIndexable(bendigo, { richNearbyTowns: 6 }), true);
    // Summary but nothing real to show -> not indexable.
    assert.equal(areas.isIndexable(bendigo, {}), false);
    assert.equal(areas.isIndexable(bendigo, { businesses: 2 }), false);
    assert.equal(areas.isIndexable(bendigo, { liveAds: 0, richNearbyTowns: 5 }), false);
  });

  await t.test('areaIndex.indexable measures the same rule from stored data', () => {
    assert.equal(areaIndex.indexable(areas.loadArea('au', 'vic', 'bendigo')), true);
    assert.equal(areaIndex.indexable(areas.loadArea('au', 'vic', 'smalltown')), false);
    assert.equal(areaIndex.indexable(areas.loadArea('us', 'ca', 'sacramento')), true);
    assert.equal(areaIndex.indexable(areas.loadArea('us', 'ca', 'tiny')), false);
  });

  // --- At a glance ----------------------------------------------------------
  await t.test('buildAreaInfo shows real facts and hides missing lines', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const { facts } = areaInfo.buildAreaInfo(
      { area: bendigo, stateName: 'Victoria', adsHere: 2, adsNearby: 0, postcode: '3550' },
      { t: i18nT, tp: i18nTp }
    );
    const joined = facts.join(' | ');
    assert.match(joined, /Population 99,122 \(2021\)/);
    assert.match(joined, /Region: City of Greater Bendigo/, 'the LGA is more useful than the state');
    assert.match(joined, /Postcode 3550/);
    assert.match(joined, /Nearest town Castlemaine/);
    assert.match(joined, /2 live ads in Bendigo/);
    assert.match(joined, /2 nearby towns and suburbs/);
    // No nearby ads -> that line is simply absent, never "0".
    assert.doesNotMatch(joined, /within 15/);
    assert.doesNotMatch(joined, /\b0\b/);
  });

  await t.test('buildAreaInfo is empty when nothing is known (block hidden)', () => {
    const smalltown = areas.loadArea('au', 'vic', 'smalltown');
    const { facts } = areaInfo.buildAreaInfo(
      { area: smalltown, stateName: null, adsHere: 0, adsNearby: 0, postcode: null },
      { t: i18nT, tp: i18nTp }
    );
    assert.deepEqual(facts, []);
  });

  await t.test('buildAreaInfo falls back to the state when the area has no LGA', () => {
    const { facts } = areaInfo.buildAreaInfo(
      { area: { name: 'Smalltown', lga: null, county: null, nearby: [] }, stateName: 'Victoria', adsHere: 0, adsNearby: 0, postcode: null },
      { t: i18nT, tp: i18nTp }
    );
    assert.deepEqual(facts, ['Region: Victoria']);
  });

  // --- Popular right now ----------------------------------------------------
  await t.test('buildPopular lists real category counts, empty when none', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    assert.deepEqual(areaInfo.buildPopular(bendigo, {}), [], 'no counts -> empty');
    const items = areaInfo.buildPopular(bendigo, { 'for-sale': 3, jobs: 1, pets: 0 });
    assert.equal(items.length, 2, 'a zero count is never listed');
    assert.equal(items[0].slug, 'for-sale', 'highest count first');
    assert.equal(items[0].count, 3);
    assert.equal(items[0].href, '/au/vic/bendigo/for-sale/');
  });

  await t.test('a repeated neighbour is listed once, with its closest distance', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const kyneton = bendigo.nearby.filter((n) => n.slug === 'kyneton');
    assert.equal(kyneton.length, 1);
    assert.equal(kyneton[0].km, 60);
  });

  await t.test('buildAreaFaq answers only from stored data', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const faq = areaInfo.buildAreaFaq(
      { area: bendigo, postcode: '3550', adsHere: 2, stateName: 'Victoria', countryName: 'Australia' },
      { t: i18nT, tp: i18nTp }
    );
    assert.equal(faq.length, 4, 'where, count, nearby, how to post');
    const text = faq.map((f) => `${f.question} ${f.answer}`).join(' | ');
    // The place query is answered first, from real names plus the postcode.
    assert.match(text, /Where is Bendigo\?/);
    assert.match(text, /Bendigo is in Victoria, Australia, postcode 3550\./);
    assert.match(text, /2 live ads in Bendigo/);
    assert.match(text, /Castlemaine \(38 km\)/);
    assert.match(text, /Kyneton \(60 km\)/, 'the closest distance is used');
    assert.doesNotMatch(text, /Kyneton \(65 km\)/);
    assert.match(text, /Post an ad button/);

    // No state/country: the postcode question stands alone instead.
    const noPlace = areaInfo.buildAreaFaq(
      { area: bendigo, postcode: '3550', adsHere: 0 },
      { t: i18nT, tp: i18nTp }
    );
    assert.match(noPlace[0].question, /What is the postcode for Bendigo\?/);

    // No postcode, no place and no neighbours: those questions are left out,
    // never faked.
    const empty = areaInfo.buildAreaFaq(
      { area: { name: 'Smalltown', slug: 'smalltown', nearby: [] }, postcode: null, adsHere: 0 },
      { t: i18nT, tp: i18nTp }
    );
    assert.equal(empty.length, 2);
    assert.match(empty[0].answer, /no live ads in Smalltown/);
    assert.doesNotMatch(empty.map((f) => f.answer).join(' '), /postcode/);
  });

  await t.test('towns sharing a postcode are listed once, biggest first, only with a page', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    // Nearby towns are already linked above, so they are not repeated here.
    const towns = areaInfo.townsInPostcode(bendigo, '3550');
    assert.deepEqual(towns.map((x) => x.slug), ['toolleen']);
    // Without a nearby list every matching town returns, biggest first.
    const all = areaInfo.townsInPostcode({ ...bendigo, nearby: [] }, '3550');
    assert.deepEqual(all.map((x) => x.slug), ['kyneton', 'castlemaine', 'toolleen']);
    assert.equal(all[0].href, '/au/vic/kyneton/');
    // No postcode / no match -> nothing, never a guessed link.
    assert.deepEqual(areaInfo.townsInPostcode(bendigo, null), []);
    assert.deepEqual(areaInfo.townsInPostcode(bendigo, '9999'), []);
  });

  await t.test('map links pin real coordinates or search the real place name', () => {
    const pinned = areaInfo.mapLinks(
      { name: 'Bendigo', lat: -36.757, lng: 144.279 },
      { stateName: 'Victoria', countryName: 'Australia' }
    );
    assert.match(pinned.osm, /openstreetmap\.org\/\?mlat=-36\.757&mlon=144\.279/);
    assert.match(pinned.directions, /destination=-36\.757%2C144\.279/);
    // No coordinates: a search for the real name, never a guessed pin.
    const searched = areaInfo.mapLinks(
      { name: 'Haynes' },
      { stateName: 'Western Australia', countryName: 'Australia' }
    );
    assert.equal(
      searched.osm,
      'https://www.openstreetmap.org/search?query=Haynes%2C%20Western%20Australia%2C%20Australia'
    );
    assert.match(searched.directions, /destination=Haynes%2C%20Western%20Australia%2C%20Australia/);
    // No name -> no link at all.
    assert.equal(areaInfo.mapLinks({}, {}), null);
    assert.equal(areaInfo.mapLinks(null), null);
  });

  await t.test('the region links only to a real town page', () => {
    assert.equal(areaInfo.regionHref({ country: 'au', state: 'vic', lga: 'Castlemaine' }), '/au/vic/castlemaine/');
    assert.equal(areaInfo.regionHref({ country: 'au', state: 'vic', lga: 'City of Greater Bendigo' }), null);
    assert.equal(areaInfo.regionHref({ country: 'au', state: 'vic' }), null);
    // A town named after its own LGA never links to itself.
    assert.equal(areaInfo.regionHref({ country: 'au', state: 'vic', slug: 'castlemaine', lga: 'Castlemaine' }), null);
  });

  await t.test('nearestTownsWithAds returns only neighbours that do have ads', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const ctx = { adsFor: (state, city) => (city === 'castlemaine' ? 2 : 0) };
    const towns = areaInfo.nearestTownsWithAds(bendigo, ctx, 8);
    assert.equal(towns.length, 1);
    assert.equal(towns[0].slug, 'castlemaine');
    assert.equal(towns[0].km, 38);
    assert.equal(towns[0].href, '/au/vic/castlemaine/');
  });

  // --- Counts per country (the brief's "how many indexable" check) ----------
  await t.test('indexable vs non-indexable areas per country', () => {
    const tally = {};
    for (const country of ['au', 'us']) {
      const ctx = areaIndex.buildContext(country);
      let yes = 0;
      let no = 0;
      for (const area of areas.listAreas(country)) {
        if (areaIndex.indexable(area, ctx)) yes += 1;
        else no += 1;
      }
      tally[country] = { yes, no };
    }
    // eslint-disable-next-line no-console
    console.log(`[area-blocks] indexable areas: ${JSON.stringify(tally)}`);
    assert.deepEqual(tally.au, { yes: 1, no: 4 });
    assert.deepEqual(tally.us, { yes: 1, no: 1 });
  });

  // --- HTTP -----------------------------------------------------------------
  // One real ad in Bendigo so the page shows a count and a "Popular" list.
  const { id } = ads.createAd({
    slug: 'bendigo-lawn-mower',
    title: 'Lawn mower for sale',
    description: 'A well-kept petrol lawn mower.',
    category: 'for-sale',
    country: 'au',
    state: 'vic',
    city: 'bendigo',
    city_name: 'Bendigo',
    price_type: 'fixed',
    contact_name: 'Test Seller',
    contact_email: 'seller@example.com',
  });
  ads.approveAd(id);
  // A second real ad in a neighbouring town, so the "near me" counts on the
  // Bendigo page and the state-wide fallback on an empty town can be tested.
  const near = ads.createAd({
    slug: 'castlemaine-books',
    title: 'Box of books',
    description: 'A box of paperback books in good condition.',
    category: 'for-sale',
    country: 'au',
    state: 'vic',
    city: 'castlemaine',
    city_name: 'Castlemaine',
    price_type: 'free',
    contact_name: 'Test Seller',
    contact_email: 'seller2@example.com',
  });
  ads.approveAd(near.id);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(`${base}${p}`);
    return { status: res.status, headers: res.headers, html: await res.text() };
  };

  try {
    await t.test('area page renders At a glance and Popular right now', async () => {
      const { status, html } = await get('/au/vic/bendigo/');
      assert.equal(status, 200);
      assert.match(html, /At a glance/);
      assert.match(html, /Postcode 3550/);
      assert.match(html, /Popular right now in Bendigo/);
      assert.match(html, /\/au\/vic\/bendigo\/for-sale\//);
      // Postcode neighbours are real index entries with a working page, and
      // already-linked nearby towns are not repeated.
      assert.match(html, /More suburbs in postcode 3550/);
      assert.match(html, /href="\/au\/vic\/toolleen\/"/);
      // The postcode heading opens the state hub's own postcode search.
      assert.match(html, /href="\/au\/vic\/\?tq=3550"[^>]*>More suburbs in postcode 3550/);
      // A place page always offers a working map and directions link.
      assert.match(html, /href="https:\/\/www\.openstreetmap\.org\/search\?query=Bendigo%2C%20Victoria%2C%20Australia"/);
      assert.match(html, /href="https:\/\/www\.google\.com\/maps\/dir\/\?api=1&amp;destination=Bendigo%2C%20Victoria%2C%20Australia"/);
      // Nearby towns carry their live count, so "near me" leads somewhere real.
      assert.match(html, /href="\/au\/vic\/castlemaine\/"[^<]*<\/a>[\s\S]{0,200}?1 listing/);
      // A town that itself has ads never shows the state-wide fallback.
      assert.doesNotMatch(html, /More in Victoria:/);
    });

    await t.test('area page answers local questions and carries matching FAQPage schema', async () => {
      const { html } = await get('/au/vic/bendigo/');
      assert.match(html, /Local questions/);
      assert.match(html, /Where is Bendigo\?/);
      assert.match(html, /Bendigo is in Victoria, Australia, postcode 3550\./);
      assert.match(html, /"@type":"FAQPage"/);
      // The visible question is the same string as the schema's.
      assert.match(html, /"name":"Where is Bendigo\?"/);
    });

    await t.test('empty town shows "be the first", never an empty Popular block', async () => {
      const { html } = await get('/au/vic/smalltown/');
      assert.match(html, /Be the first to post a free ad in Smalltown/);
      // The empty state names the town, not the whole country.
      assert.match(html, /Be the first to post in Smalltown - it&#39;s free/);
      assert.doesNotMatch(html, /Popular right now in Smalltown/);
      // The prefilled post button is present.
      assert.match(html, /\/post\/\?country=au&amp;state=vic&amp;city=smalltown/);
      // Asking for what is missing is a real path, not a fake listing. The
      // town is an area file, not a seeded city, so it uses the form's
      // "city not listed" option with the real name prefilled.
      assert.match(html, /Post a wanted ad/);
      assert.match(html, /\/post\/\?country=au&amp;state=vic&amp;city=__other__&amp;city_other=Smalltown&amp;category=wanted/);
      // A way back up to the state hub.
      assert.match(html, /href="\/au\/vic\/"[^>]*>See all towns and suburbs in Victoria/);
      // Nothing here or nearby: the measured state-wide count is the next step.
      assert.match(html, /More in Victoria: 2 live ads/);
      assert.match(html, /<a href="\/au\/vic\/">More in Victoria: 2 live ads<\/a>/);
      // No postcode known -> no postcode section, never an empty heading.
      assert.doesNotMatch(html, /More suburbs in postcode/);
    });

    await t.test('a keyword search with no town match offers the wider real search', async () => {
      const { html } = await get('/au/vic/smalltown/?q=lawn');
      // The empty state answers the actual query instead of ignoring it.
      assert.match(html, /No ads match/);
      assert.match(html, /Smalltown yet/);
      // The lawn mower lives in Bendigo, so the state search is offered with
      // its real count - never a link to a second empty page.
      assert.match(html, /Search wider: 1 matching ad in Victoria/);
      assert.match(html, /href="\/au\/vic\/\?q=lawn"/);
    });

    await t.test('category page: unique title, intro, sort options, noindex at 0 ads', async () => {
      // Jobs in Bendigo has no live ads -> noindex, intro present.
      const empty = await get('/au/vic/bendigo/jobs/');
      assert.equal(empty.status, 200);
      assert.match(empty.html, /<meta name="robots" content="noindex,follow">/);
      assert.match(empty.html, /Jobs ads in Bendigo/);
      assert.match(empty.html, /<option value="nearest"/);
      assert.match(empty.html, /<option value="recent"/);
      assert.match(empty.html, /<option value="a-z"/);
      assert.match(empty.html, /<title>Jobs in Bendigo, Victoria - free local ads \| ListNear Australia<\/title>/);
    });

    await t.test('home page carries FAQPage schema matching the visible FAQ', async () => {
      const { html } = await get('/');
      assert.match(html, /"@type":"FAQPage"/);
      assert.match(html, /Is it free to post\?/);
      assert.match(html, /<h2[^>]*>Frequently asked questions<\/h2>/);
    });
  } finally {
    server.close();
  }
});
