'use strict';

/**
 * Guard tests for the "wrong area-page text" fixes.
 *
 * Covers:
 *   - JOB 1: the Wikipedia matching guard (store-time via areas.loadArea and
 *     render-time), the revalidate cleanup script, and the rule that a page
 *     which loses its summary and has no real info becomes noindex and drops
 *     out of the sitemap.
 *   - JOB 2: the postcode format + country guard on the source, the state index
 *     and the render path ("Springfield 07081" is dropped in Victoria while
 *     "Bendigo 3550" stays).
 *   - JOB 3: the title/description builders never exceed 70 chars and never
 *     say "0 ads" / "0 classified".
 *   - JOB 4: the Place JSON-LD `sameAs`/`geo` and the ItemList block.
 *
 * Everything runs against throwaway directories; no test touches the real
 * database, the tracked fixtures or the network.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'listnear-guards-'));
const AREAS_TMP = path.join(TMP, 'areas');

// --- Fixture area tree -------------------------------------------------------
// hamilton: a US (Georgia) article left on an Australian page -> must be
// dropped by the guard so the page shows no foreign text and no photo.
const VIC = path.join(AREAS_TMP, 'au', 'vic');
fs.mkdirSync(VIC, { recursive: true });
fs.writeFileSync(
  path.join(VIC, 'hamilton.json'),
  JSON.stringify({
    name: 'Hamilton',
    state: 'vic',
    country: 'au',
    wiki: {
      extract: 'Hamilton is a city in Harris County, Georgia, United States.',
      title: 'Hamilton, Georgia',
      url: 'https://en.wikipedia.org/wiki/Hamilton,_Georgia',
    },
    photo: {
      file: 'Hamilton.jpg',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Hamilton.jpg',
    },
  })
);
// bendigo: a correct local article -> must still be shown with its photo.
fs.writeFileSync(
  path.join(VIC, 'bendigo.json'),
  JSON.stringify({
    name: 'Bendigo',
    state: 'vic',
    country: 'au',
    lga: 'City of Greater Bendigo',
    lat: -36.757,
    lng: 144.279,
    wiki: {
      extract:
        'Bendigo is an Australian city in north-central Victoria, about 150 kilometres north-west of Melbourne.',
      title: 'Bendigo',
      url: 'https://en.wikipedia.org/wiki/Bendigo',
    },
    photo: {
      file: 'Bendigo_CBD.jpg',
      url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Bendigo_CBD.jpg',
    },
    nearby: [
      { name: 'Bendigo', slug: 'bendigo', km: 0 },
      { name: 'Castlemaine', slug: 'castlemaine', km: 38 },
    ],
    // Three real directory businesses make this area indexable under the JOB 2
    // rule, so the sitemap gate below has a genuinely indexable page to list.
    businesses: [
      { name: 'Bendigo Bakery', category: 'bakery', url: 'https://example.org/bendigo-bakery' },
      { name: 'Bendigo Books', category: 'books', url: 'https://example.org/bendigo-books' },
      { name: 'Bendigo Motors', category: 'cars', url: 'https://example.org/bendigo-motors' },
    ],
  })
);
// A US ZIP ("07081") next to an Australian town + a valid 4-digit AU code.
fs.writeFileSync(
  path.join(VIC, '_index.json'),
  JSON.stringify([
    { slug: 'bendigo', name: 'Bendigo', population: 99122, postcode: '3550' },
    { slug: 'springfield', name: 'Springfield', population: 0, postcode: '07081' },
  ])
);

process.env.NODE_ENV = 'test';
process.env.SITE = 'au';
process.env.DB_DIR = TMP;
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.AREAS_DIR = AREAS_TMP;
process.env.SESSION_SECRET = 'test-secret';
delete process.env.AREA_PAGES_INDEXING;
delete process.env.AREA_PAGES_ENABLED;

const areaWiki = require('../src/utils/areaWiki');
const { isValidPostcode } = require('../src/utils/postcode');
const areas = require('../src/config/areas');
const config = require('../src/config');
const areaSeo = require('../src/utils/areaSeo');
const jsonld = require('../src/utils/jsonld');
const importer = require('../scripts/import-areas');
const enricher = require('../scripts/enrich-areas');
const revalidate = require('../scripts/areas/revalidate');
const sitemapCache = require('../src/utils/sitemapCache');
const app = require('../src/server');

test('area guards', async (t) => {
  // --- JOB 1: Wikipedia matching -------------------------------------------
  await t.test('matchSummary accepts only a same-country candidate', () => {
    // A summary naming another country is rejected outright.
    assert.equal(
      areaWiki.matchSummary(
        { extract: 'Hamilton is a city in Harris County, Georgia, United States.' },
        { country: 'au', state: 'vic' }
      ).ok,
      false
    );
    // Same country + own state named in the text is accepted.
    assert.equal(
      areaWiki.matchSummary(
        { extract: 'Bendigo is a city in Victoria, Australia.' },
        { country: 'au', state: 'vic' }
      ).ok,
      true
    );
    // Coordinates within 25 km are enough.
    assert.equal(
      areaWiki.matchSummary(
        { extract: 'A place.' },
        { country: 'au', state: 'vic', areaLat: -36.75, areaLng: 144.28, wikiLat: -36.76, wikiLng: 144.29 }
      ).ok,
      true
    );
    // The GeoNames record's own article link is accepted.
    assert.equal(
      areaWiki.matchSummary(
        { extract: 'A place.', url: 'https://en.wikipedia.org/wiki/Foo' },
        { country: 'au', state: 'vic', geonamesWiki: 'Foo' }
      ).ok,
      true
    );
    // No evidence at all -> rejected (never guessed).
    assert.equal(areaWiki.matchSummary({ extract: 'A place.' }, { country: 'au', state: 'vic' }).ok, false);
    // A US state named "Georgia" is fine for a US area (not the country).
    assert.equal(
      areaWiki.matchSummary(
        { extract: 'Springfield is a city in Georgia, United States.' },
        { country: 'us', state: 'ga' }
      ).ok,
      true
    );
  });

  await t.test('namesOtherCountry respects the own country and own state', () => {
    // Naming the own country wins, even when the text also contains a word that
    // looks like another country ("New England Highway" -> "England").
    assert.equal(
      areaWiki.namesOtherCountry('The New England Highway runs through New South Wales, Australia.', 'au', 'nsw'),
      false
    );
    // Naming the own state is enough, even with another country's adjective.
    assert.equal(
      areaWiki.namesOtherCountry('A Bendigo suburb in Victoria, named by French settlers.', 'au', 'vic'),
      false
    );
    // Only a different country named -> still rejected.
    assert.equal(areaWiki.namesOtherCountry('Hamilton is a city in Georgia, United States.', 'au', 'vic'), true);
    // Unknown country -> nothing to compare, never "wrong".
    assert.equal(areaWiki.namesOtherCountry('Anywhere.', 'zz', 'vic'), false);
  });

  await t.test('matchSummary keeps a good summary that also mentions another country', () => {
    // Own country + own state named, so an incidental "Welsh" does not reject it.
    assert.deepEqual(
      areaWiki.matchSummary(
        { extract: 'Bendigo (Victoria, Australia) is twinned with a Welsh town.' },
        { country: 'au', state: 'vic' }
      ),
      { ok: true, reason: 'text-state' }
    );
  });

  await t.test('loader drops a wrong-country summary (and its photo)', () => {
    const hamilton = areas.loadArea('au', 'vic', 'hamilton');
    assert.ok(hamilton, 'the area itself still loads');
    assert.equal(hamilton.wiki, null, 'a US article is never kept on an AU page');
    assert.equal(hamilton.photo, null, 'the photo went with the dropped article');
    // The correct local article survives untouched.
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    assert.ok(bendigo.wiki.extract.includes('Victoria'));
    assert.ok(bendigo.photo.url.startsWith('https://commons.wikimedia.org/'));
    assert.equal(areas.isRich(hamilton, 0), false, 'no summary -> not rich');
  });

  // --- JOB 2: postcode format + country ------------------------------------
  await t.test('postcode guard: format per country', () => {
    assert.equal(isValidPostcode('au', '3550'), true);
    assert.equal(isValidPostcode('au', '07081'), false, 'a 5-digit US ZIP is not an AU postcode');
    assert.equal(isValidPostcode('us', '07081'), true);
    assert.equal(isValidPostcode('us', '3550'), false, 'a 4-digit code is not a US ZIP');
    assert.equal(isValidPostcode('au', ''), false);
  });

  await t.test('importer: a US ZIP never attaches to an AU town', () => {
    const text = [
      'US\t07081\tSpringfield\tMassachusetts\tMA',
      'AU\t3550\tBendigo\tVictoria\tvic',
      'AU\t07081\tWrongtown\tVictoria\tvic',
    ].join('\n');
    const au = importer.parsePostcodes(text, { country: 'au' });
    assert.equal(au.has('vic|bendigo'), true, 'the real AU postcode is kept');
    assert.equal(au.has('vic|springfield'), false, 'the US-sourced ZIP is dropped by the country check');
    assert.equal(au.has('vic|wrongtown'), false, 'a 5-digit code is dropped by the format check');
  });

  await t.test('enrich: the state index drops a wrong-country/format postcode', () => {
    const index = enricher.buildStateIndex(
      [{ slug: 'bendigo', name: 'Bendigo', country: 'au' }, { slug: 'springfield', name: 'Springfield', country: 'au' }],
      {
        bendigo: { postcodes: ['3550'], country: 'au' },
        springfield: { postcodes: ['07081'], country: 'us' },
      },
      'au'
    );
    assert.equal(index.find((e) => e.slug === 'bendigo').postcode, '3550');
    assert.equal(index.find((e) => e.slug === 'springfield').postcode, null);
  });

  await t.test('render: stateIndex drops a bad postcode', () => {
    const idx = areas.stateIndex('au', 'vic');
    assert.equal(idx.find((e) => e.slug === 'bendigo').postcode, '3550');
    assert.equal(idx.find((e) => e.slug === 'springfield').postcode, null);
  });

  // --- JOB 3: titles and descriptions --------------------------------------
  await t.test('titles stay short and descriptions never say "0 ads"', () => {
    const towns = ['Bendigo', 'Bonne-Terre-Sainte-Croix', 'Saint-Remy-en-Bouzemont-Saint-Genest-et-Isson'];
    for (const town of towns) {
      const title = areaSeo.areaTitle({ town, state: 'Victoria', stateCode: 'vic', siteName: 'ListNear Australia' });
      assert.ok(title.length <= areaSeo.TITLE_HARD_MAX, `title too long: ${title}`);
      assert.match(title, /Classifieds/);
      const cat = areaSeo.categoryTitle({ category: 'Jobs', town, state: 'Victoria', siteName: 'ListNear Australia' });
      assert.ok(cat.length <= areaSeo.TITLE_HARD_MAX, `category title too long: ${cat}`);
    }
    const descs = [
      areaSeo.areaDescription({ town: 'Bendigo', state: 'Victoria', adCount: 0 }),
      areaSeo.areaDescription({ town: 'Bendigo', state: 'Victoria', adCount: 3, summary: 'Bendigo is a city in Victoria. More text.' }),
      areaSeo.categoryDescription({ category: 'Jobs', town: 'Bendigo', state: 'Victoria', adCount: 0, siteName: 'ListNear Australia' }),
      areaSeo.hubDescription({ place: 'Victoria', townCount: 0 }),
      areaSeo.hubDescription({ place: 'Victoria', townCount: 12 }),
    ];
    for (const d of descs) {
      assert.doesNotMatch(d, /0 ads/i);
      assert.doesNotMatch(d, /0 classified/i);
      assert.ok(d.length <= areaSeo.DESC_MAX);
    }
    // A real count and the summary's first sentence do appear when they exist.
    const withData = areaSeo.areaDescription({ town: 'Bendigo', state: 'Victoria', adCount: 3, summary: 'Bendigo is a city in Victoria. Second.' });
    assert.match(withData, /3 ads right now/);
    assert.match(withData, /Bendigo is a city in Victoria\./);
    assert.doesNotMatch(withData, /Second/);
    // A single ad is singular, never "1 ads".
    const one = areaSeo.areaDescription({ town: 'Bendigo', state: 'Victoria', adCount: 1 });
    assert.match(one, /1 ad right now/);
    assert.doesNotMatch(one, /1 ads/);
    const oneCat = areaSeo.categoryDescription({ category: 'Jobs', town: 'Bendigo', state: 'Victoria', adCount: 1, siteName: 'ListNear Australia' });
    assert.match(oneCat, /1 ad right now/);
    assert.doesNotMatch(oneCat, /1 ads/);
    // The lead sentence carries both "local ads" and "local classifieds".
    const lead = areaSeo.areaDescription({ town: 'Bruthen', state: 'Victoria', adCount: 0 });
    assert.match(lead, /local ads and local classifieds/);
    assert.match(lead, /near you in Bruthen, Victoria/);
    // A Wikipedia sentence that does not fit whole is left out, never cut mid-phrase.
    const clean = areaSeo.areaDescription({
      town: 'Bruthen',
      state: 'Victoria',
      adCount: 0,
      summary: 'Bruthen is a town in the Shire of East Gippsland, Victoria, Australia, between Bairnsdale and Ensay on the Great Alpine Road.',
    });
    assert.ok(clean.length <= areaSeo.DESC_MAX);
    assert.doesNotMatch(clean, /Great Alpine/);
    assert.match(clean, /\.$/);
    // A long place shortens the title but keeps it under the hard maximum.
    const hub = areaSeo.hubTitle({ place: 'A Very Long Region Name That Runs On And On', siteName: 'ListNear' });
    assert.ok(hub.length <= areaSeo.TITLE_HARD_MAX);
    // The state code is kept when it is what makes the title specific.
    const eightMile = areaSeo.areaTitle({ town: 'Eight Mile Plains', state: 'Queensland', stateCode: 'qld', siteName: 'ListNear Australia' });
    assert.match(eightMile, /Eight Mile Plains, QLD/);
    assert.ok(eightMile.length <= areaSeo.TITLE_TARGET);
    // A known postcode joins the description; an unknown one is left out.
    const withPostcode = areaSeo.areaDescription({ town: 'Eight Mile Plains', state: 'Queensland', adCount: 0, postcode: '4113' });
    assert.match(withPostcode, /\(postcode 4113\)/);
    assert.ok(withPostcode.length <= areaSeo.DESC_MAX);
    assert.doesNotMatch(areaSeo.areaDescription({ town: 'Bendigo', state: 'Victoria', adCount: 0 }), /postcode/);
  });

  // --- JOB 4: schema --------------------------------------------------------
  await t.test('Place JSON-LD carries sameAs and geo; ItemList only with rows', () => {
    const bendigo = areas.loadArea('au', 'vic', 'bendigo');
    const place = JSON.parse(jsonld.placeJsonLd(bendigo, { stateName: 'Victoria', countryName: 'Australia' }));
    assert.equal(place['@type'], 'Place');
    assert.equal(place.sameAs, 'https://en.wikipedia.org/wiki/Bendigo');
    assert.equal(place.geo.latitude, -36.757);
    // A page with no ads and no rows claims no ItemList.
    assert.equal(jsonld.itemListJsonLd([], {}), null);
    const list = JSON.parse(jsonld.itemListJsonLd([{ name: 'A bike', url: 'https://au.listnear.app/ad/x/y' }]));
    assert.equal(list['@type'], 'ItemList');
    assert.equal(list.itemListElement[0].name, 'A bike');
  });

  // --- JOB 1: revalidate cleanup -------------------------------------------
  await t.test('revalidate: dry-run reports, apply clears only the wrong fields', () => {
    const dir = path.join(TMP, 'revalidate');
    const vic = path.join(dir, 'au', 'vic');
    fs.mkdirSync(vic, { recursive: true });
    fs.writeFileSync(
      path.join(vic, 'wrong.json'),
      JSON.stringify({ name: 'Wrong', country: 'au', wiki: { extract: 'A town in Texas, United States.', url: 'https://en.wikipedia.org/wiki/Wrong' }, photo: { file: 'x.jpg', url: 'https://commons.wikimedia.org/wiki/Special:FilePath/x.jpg' }, keep: 'yes' })
    );
    fs.writeFileSync(path.join(vic, '_index.json'), JSON.stringify([{ slug: 'springfield', name: 'Springfield', postcode: '07081' }]));

    assert.equal(revalidate.summaryIsWrong({ wiki: { extract: 'A town in Texas, United States.' } }, 'au'), true);
    assert.equal(revalidate.postcodeIsWrong('au', '07081'), true);
    assert.equal(revalidate.postcodeIsWrong('au', '3550'), false);

    // Dry run writes nothing.
    const dry = revalidate.revalidateAreas({ areasDir: dir, apply: false });
    assert.equal(dry.summaryTotal, 1);
    assert.equal(dry.postcodeTotal, 1);
    assert.ok(fs.readFileSync(path.join(vic, 'wrong.json'), 'utf8').includes('wiki'), 'dry run keeps the file as-is');

    // Apply clears only the failing fields.
    const applied = revalidate.revalidateAreas({ areasDir: dir, apply: true });
    assert.equal(applied.applied, true);
    const cleaned = JSON.parse(fs.readFileSync(path.join(vic, 'wrong.json'), 'utf8'));
    assert.equal(cleaned.wiki, undefined);
    assert.equal(cleaned.photo, undefined);
    assert.equal(cleaned.keep, 'yes', 'unrelated fields are never touched');
    const idx = JSON.parse(fs.readFileSync(path.join(vic, '_index.json'), 'utf8'));
    assert.equal(idx[0].postcode, null);
  });

  // --- HTTP: rendering ------------------------------------------------------
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(`${base}${p}`);
    return { status: res.status, html: await res.text() };
  };

  try {
    await t.test('hamilton: no Georgia text, noindex, brand og:image', async () => {
      const { status, html } = await get('/au/vic/hamilton/');
      assert.equal(status, 200);
      assert.doesNotMatch(html, /Georgia/);
      assert.doesNotMatch(html, /Harris County/);
      assert.doesNotMatch(html, /area-intro/);
      assert.match(html, /<meta name="robots" content="noindex,follow">/);
      assert.match(html, /property="og:image" content="https:\/\/au\.listnear\.app\/img\/og-listnear\.png"/);
      assert.match(html, /name="twitter:image"/);
    });

    await t.test('bendigo: keeps its own summary, photo and stronger title', async () => {
      const { html } = await get('/au/vic/bendigo/');
      assert.match(html, /Free local ads in Bendigo, Victoria/);
      assert.match(html, /https:\/\/en\.wikipedia\.org\/wiki\/Bendigo/);
      assert.doesNotMatch(html, /Listings in Bendigo/);
      assert.doesNotMatch(html, /0 classified/i);
      assert.doesNotMatch(html, /0 ads/i);
      // The area's own photo is used for sharing.
      assert.match(html, /property="og:image" content="https:\/\/commons\.wikimedia\.org\//);
      // "Nearby" never lists the current area itself.
      const nearby = html.match(/Nearby towns and suburbs[\s\S]*?<\/section>/);
      if (nearby) assert.doesNotMatch(nearby[0], /href="\/au\/vic\/bendigo\/"/);
    });

    await t.test('state hub: valid postcode shown, US ZIP never', async () => {
      const { html } = await get('/au/vic/');
      assert.match(html, /href="\/au\/vic\/bendigo\/"/);
      assert.match(html, /3550/);
      assert.doesNotMatch(html, /07081/);
      // The search box carries a visible button and an AU example hint.
      assert.match(html, /<button class="btn btn-brand" type="submit">Search<\/button>/);
      assert.match(html, /Bendigo or 3550/);
      // The hub keeps its BreadcrumbList and adds page-type structured data.
      assert.match(html, /"@type":"BreadcrumbList"/);
      assert.match(html, /"@type":"CollectionPage"/);
      assert.match(html, /"@type":"ItemList"/);
    });

    await t.test('country hub: CollectionPage plus the states ItemList', async () => {
      const { html } = await get('/au/');
      assert.match(html, /"@type":"BreadcrumbList"/);
      assert.match(html, /"@type":"CollectionPage"/);
      assert.match(html, /"@type":"ItemList"/);
      assert.match(html, /"@type":"ListItem"/);
    });

    await t.test('sitemap: a page that lost its summary is not listed', async () => {
      process.env.AREA_PAGES_INDEXING = 'true';
      try {
        assert.equal(config.areaPages.indexing, true);
        // Turning indexing on starts a background build (a new cache key); wait
        // for it so the child sitemap has a ready copy to serve.
        await sitemapCache.warmAll();
        // Area pages live in the capped per-state child sitemap.
        const { html } = await get('/sitemap-au-vic.xml');
        assert.match(html, /\/au\/vic\/bendigo\//, 'the rich page is listed');
        assert.doesNotMatch(html, /\/au\/vic\/hamilton\//, 'the thin page is not listed');
      } finally {
        delete process.env.AREA_PAGES_INDEXING;
      }
    });
  } finally {
    server.close();
  }
});
