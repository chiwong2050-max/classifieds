'use strict';

const config = require('../config');
const ads = require('../db/ads');
const areas = require('../config/areas');
const { CATEGORIES, getCategory, categoryName } = require('../config/categories');
const { getCountry, getState, getCity, slugify, allCities } = require('../config/locations');
const { listingUrl, absolute, adUrl } = require('../utils/urls');
const { breadcrumbJsonLd, placeJsonLd, collectionPageJsonLd, itemListJsonLd, faqJsonLd } = require('../utils/jsonld');
const { normalize: normName, similarity, closestMatch } = require('../utils/fuzzy');
const { suggestPlace } = require('../utils/spelling');
const areaSeo = require('../utils/areaSeo');
const areaIndex = require('../utils/areaIndex');
const areaInfo = require('../utils/areaInfo');
const siteStats = require('../utils/siteStats');
const { buildGlance } = require('../utils/glance');
const { t, tp } = require('../config/i18n');

const PER_PAGE = 24;
// Nearest / Newest / A to Z are the sorts the brief asks for on a place or a
// category page; the two price sorts are kept for the ad listings that carry a
// price. An unknown value simply falls back to Newest.
const SORTS = ['recent', 'nearest', 'newest', 'a-z', 'price-asc', 'price-desc'];
// Town/suburb index pagination (country/state hub pages).
const HUB_PER_PAGE = 60;
const HUB_MATCH_MIN = 0.8;
// Confidence needed before a misspelled town URL is corrected.
const TOWN_MATCH_MIN = 0.8;

function toCents(dollars) {
  if (dollars === undefined || dollars === null || dollars === '') return null;
  const n = Number(String(dollars).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * Resolve a `/country/state/city/category/` style path into location parts.
 * Returns null when the path is not a valid location hierarchy.
 */
function resolveLocation(segments) {
  const country = segments[0];
  const countryObj = getCountry(country);
  if (!countryObj) return null;

  const parts = { country, countryName: countryObj.name, state: null, stateName: null, city: null, cityName: null, category: null };
  let i = 1;

  if (i < segments.length && getState(country, segments[i])) {
    parts.state = segments[i];
    parts.stateName = getState(country, parts.state).name;
    i += 1;
  }
  if (parts.state && i < segments.length) {
    const city = getCity(country, parts.state, segments[i]);
    if (city) {
      parts.city = city.slug;
      parts.cityName = city.name;
      i += 1;
    } else if (!getCategory(segments[i])) {
      // Not a seeded city. Accept it when the server team has dropped an area
      // file for it, so any suburb or town gets an area page too.
      const slug = String(segments[i]).toLowerCase();
      const area = areas.loadArea(country, parts.state, slug);
      if (area) {
        parts.city = slug;
        parts.cityName = area.name;
        i += 1;
      }
    }
  }
  if (i < segments.length && getCategory(segments[i])) {
    parts.category = segments[i];
    i += 1;
  }
  if (i !== segments.length) return null;
  return parts;
}

/**
 * Build a location object from query params, used by the global /search page
 * so keyword searches can still be scoped to a country/state/city/category.
 */
function locationFromQuery(query) {
  const requested = String(query.country || config.site.country).toLowerCase();
  const countrySlug = getCountry(requested) ? requested : config.site.country;
  const countryObj = getCountry(countrySlug);
  const parts = { country: countrySlug, countryName: countryObj.name, state: null, stateName: null, city: null, cityName: null, category: null };

  if (query.state && getState(parts.country, query.state)) {
    parts.state = query.state;
    parts.stateName = getState(parts.country, parts.state).name;
  }
  if (parts.state && query.city) {
    const city = getCity(parts.country, parts.state, query.city);
    if (city) {
      parts.city = city.slug;
      parts.cityName = city.name;
    }
  }
  if (query.category && getCategory(query.category)) parts.category = query.category;
  return parts;
}

// --- Country/state hub index ------------------------------------------------
// A state page lists its towns A-Z (biggest first) with a typo-tolerant search
// that also accepts a postcode. The list is assembled from the light per-state
// `_index.json` (written by the area build/enrich jobs) plus the seeded
// catalogue cities, so a state with no area files yet still lists its cities.

/** Grouping letter for a town name (accent-folded; non-letters group as "#"). */
function accentLetter(name) {
  const first = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .charAt(0)
    .toUpperCase();
  return /[A-Z]/.test(first) ? first : '#';
}

/** Merge the per-state town index with the seeded catalogue cities. */
function stateTowns(country, state) {
  const bySlug = new Map();
  for (const e of areas.stateIndex(country, state)) {
    if (!e.slug || !e.name) continue;
    bySlug.set(e.slug, {
      slug: e.slug,
      name: e.name,
      population: Number.isFinite(e.population) ? e.population : 0,
      postcode: e.postcode || null,
    });
  }
  const region = getState(country, state);
  for (const cityName of (region && region.cities) || []) {
    const slug = slugify(cityName);
    if (bySlug.has(slug)) continue;
    bySlug.set(slug, { slug, name: cityName, population: 0, postcode: null });
  }
  return [...bySlug.values()];
}

/** Filter a town list by a search query (postcode or typo-tolerant name). */
function matchTowns(towns, q) {
  const raw = String(q || '').trim();
  if (!raw) return { towns, fuzzy: false };
  const needle = normName(raw);
  const digits = raw.replace(/[^0-9]/g, '');
  const exact = towns.filter((item) => {
    if (digits && item.postcode && String(item.postcode).split(/\s+/).includes(digits)) return true;
    return needle.length >= 2 && normName(item.name).includes(needle);
  });
  if (exact.length) return { towns: exact, fuzzy: false };
  // Nothing exact: offer the closest real town name (typo tolerance).
  let best = null;
  let bestScore = 0;
  for (const item of towns) {
    const score = similarity(needle, normName(item.name));
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (best && bestScore >= HUB_MATCH_MIN) return { towns: [best], fuzzy: true };
  return { towns: [], fuzzy: false };
}

/** Build the country (states) or state (towns A-Z) hub index, or null. */
function buildHub(loc, query) {
  if (loc.category || loc.city) return null;

  if (!loc.state) {
    const country = getCountry(loc.country);
    const states = Object.entries(country.regions)
      .map(([slug, region]) => ({
        slug,
        name: region.name,
        href: listingUrl({ country: loc.country, state: slug }),
        towns: areas.stateIndex(loc.country, slug).length,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { kind: 'states', states };
  }

  const all = stateTowns(loc.country, loc.state).sort(
    (a, b) => b.population - a.population || a.name.localeCompare(b.name)
  );
  const letters = [...new Set(all.map((town) => accentLetter(town.name)))].sort();
  const letter = /^[A-Z#]$/i.test(String(query.letter || '')) ? String(query.letter).toUpperCase() : null;
  let list = letter ? all.filter((town) => accentLetter(town.name) === letter) : all;
  const q = String(query.tq || '').trim();
  if (q) list = matchTowns(list, q).towns;

  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / HUB_PER_PAGE));
  const page = Math.min(totalPages, Math.max(1, parseInt(query.hp, 10) || 1));
  const towns = list
    .slice((page - 1) * HUB_PER_PAGE, page * HUB_PER_PAGE)
    .map((town) => ({
      ...town,
      href: listingUrl({ country: loc.country, state: loc.state, city: town.slug }),
    }));

  return {
    kind: 'towns',
    towns,
    letters,
    letter,
    q,
    total,
    page,
    totalPages,
    baseUrl: listingUrl(loc),
  };
}

/**
 * The real path for a misspelled town URL, or null.
 *
 * A long-tail search can spell a suburb differently from the data ("dickie
 * beach" for Dicky Beach), and the misspelled URL would otherwise be a 404.
 * We only correct it when the closest real town is a confident, unambiguous
 * match and that town actually has a page, so a 301 can never point at
 * another dead end. The category segment is kept only when it is real.
 */
function correctTownPath(segments) {
  if (!Array.isArray(segments) || segments.length < 3 || segments.length > 4) return null;
  const [country, state, citySegment, categorySegment] = segments;
  if (!getCountry(country) || !getState(country, state)) return null;
  // An exact category is a real page, not a misspelled town.
  if (getCategory(citySegment)) return null;
  let category = null;
  if (categorySegment) {
    category = getCategory(categorySegment);
    if (!category) return null;
  }
  const match = closestMatch(citySegment, stateTowns(country, state), {
    minScore: TOWN_MATCH_MIN,
    key: (town) => town.name,
  });
  if (!match) return null;
  const town = match.item;
  if (town.slug === citySegment) return null;
  // Never redirect to a page that would itself be a 404.
  if (!getCity(country, state, town.slug) && !areas.loadArea(country, state, town.slug)) return null;
  return listingUrl({ country, state, city: town.slug, category: category ? category.slug : null });
}

/**
 * Shared renderer for location/category listing pages and the global search
 * page. Keeps filtering, pagination and metadata in one place.
 */
function renderListing(req, res, { loc, baseUrl, isSearch = false }) {
  // Public location/category pages are cached at the edge for crawlers (and
  // anyone else) so a burst of AI traffic is served from cache instead of the
  // app, while the cache revalidates hourly in the background. The global
  // search page is never cached (it is per-query and noindex).
  if (!isSearch) {
    res.set('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  }

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const sort = SORTS.includes(req.query.sort) ? req.query.sort : 'recent';
  const filters = {
    country: loc.country,
    state: loc.state,
    city: loc.city,
    category: loc.category,
    q: (req.query.q || '').trim() || null,
    priceMin: toCents(req.query.priceMin),
    priceMax: toCents(req.query.priceMax),
  };

  let { rows, total } = ads.searchAds(filters, {
    limit: PER_PAGE,
    offset: (page - 1) * PER_PAGE,
    sort,
  });

  // Typo-tolerant search: when a keyword search finds nothing, look for a close
  // seeded place name ("melborne" -> "Melbourne"), re-run scoped to that real
  // place, and tell the visitor what we showed instead. We only ever offer a
  // real catalogue place - never a fabricated ad - and exact postcode, town and
  // title matches are untouched because this runs only when the query found 0.
  let didYouMean = null;
  if (isSearch && filters.q && total === 0) {
    const suggestion = suggestPlace(filters.q);
    const cityRec = suggestion ? allCities().find((c) => c.cityName === suggestion.suggestion) : null;
    if (cityRec && cityRec.country === loc.country) {
      const corrected = ads.searchAds(
        {
          country: filters.country,
          state: cityRec.state,
          city: cityRec.city,
          category: filters.category,
          q: null,
          priceMin: filters.priceMin,
          priceMax: filters.priceMax,
        },
        { limit: PER_PAGE, offset: (page - 1) * PER_PAGE, sort }
      );
      rows = corrected.rows;
      total = corrected.total;
      loc = { ...loc, state: cityRec.state, stateName: cityRec.stateName, city: cityRec.city, cityName: cityRec.cityName };
      didYouMean = {
        place: cityRec.cityName,
        href: listingUrl({ country: cityRec.country, state: cityRec.state, city: cityRec.city }),
      };
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));

  // Area hub: a plain city page (never a category or search page) that has
  // real content dropped by the server team. Sections render only when the
  // data exists (see the areaHub partial); nothing is ever placeholder text.
  // loadArea also enforces the AREA_PAGES_ENABLED rollout allow-list, so a
  // disabled country/state simply renders the plain classifieds page.
  let areaHub = !isSearch && loc.city && !loc.category
    ? areas.loadArea(loc.country, loc.state, loc.city)
    : null;
  // Keep the loader's own area (with its real nearby slugs) for the facts and
  // the indexability decision; the view copy below only decorates the links.
  const rawArea = areaHub;
  // One aggregate ad-count query for the whole country, reused by the facts,
  // the nearby-town counts and the empty-town fallback below. Only area pages
  // need it, so plain country/state/category pages never pay for it.
  const areaCtx = rawArea ? areaIndex.buildContext(loc.country) : null;
  if (areaHub) {
    // Link a nearby area only when it actually has a page (a seeded city or an
    // area file), so we never render a link that 404s. The current area is
    // never listed as one of its own neighbours. Its live ad count says which
    // neighbours are worth a visit ("near me"), and a zero count is omitted.
    areaHub = {
      ...areaHub,
      nearby: areaHub.nearby
        .filter((n) => n.slug !== areaHub.slug)
        .map((n) => ({
          name: n.name,
          slug: n.slug,
          km: n.km,
          count: areaCtx ? areaCtx.adsFor(loc.state, n.slug) : 0,
          href: getCity(loc.country, loc.state, n.slug) || areas.loadArea(loc.country, loc.state, n.slug)
            ? listingUrl({ country: loc.country, state: loc.state, city: n.slug })
            : null,
        })),
    };
  }

  // The light per-state index entry (guarded postcode) for this area. Read
  // once so the meta description, the At a glance facts and the FAQ agree.
  const areaIndexEntry = rawArea
    ? areas.stateIndex(loc.country, loc.state).find((entry) => entry.slug === rawArea.slug)
    : null;
  const areaPostcode = areaIndexEntry ? areaIndexEntry.postcode : null;

  // Decorate the area with the links that are real for THIS place: the local
  // government area's own page when it exists, and the other suburbs sharing
  // the postcode (read from the same light state index as the postcode above).
  if (areaHub) {
    areaHub = {
      ...areaHub,
      postcode: areaPostcode,
      regionHref: areaInfo.regionHref(areaHub),
      postcodeTowns: areaInfo.townsInPostcode(areaHub, areaPostcode),
      // The state hub can list every town in a postcode, so the postcode and
      // the map become real next steps, not just plain text.
      postcodeHref: areaPostcode && loc.state
        ? `${listingUrl({ country: loc.country, state: loc.state })}?tq=${encodeURIComponent(areaPostcode)}`
        : null,
      mapLinks: areaInfo.mapLinks(rawArea, { stateName: loc.stateName, countryName: loc.countryName }),
    };
  }

  // Country/state hub index (states list, or towns A-Z with search).
  const hub = !isSearch ? buildHub(loc, req.query) : null;

  // --- Titles, meta, canonical, robots, breadcrumbs ---
  const placeLabel = loc.cityName || loc.stateName || loc.countryName;
  const catLabel = loc.category ? categoryName(loc.category) : t('listing.allCategories');
  const pageLabel = page > 1 ? t('listing.pageSuffix', { page }) : '';
  const siteName = config.site.name;

  let title;
  let metaDescription;
  let canonical;
  let robots;
  let crumbs;

  if (isSearch) {
    title = filters.q
      ? t('listing.searchResultsFor', { query: filters.q }) + pageLabel
      : t('listing.searchIn', { place: placeLabel }) + pageLabel;
    metaDescription = t('listing.metaSearch', {
      siteName,
      queryClause: filters.q ? ` for "${filters.q}"` : '',
      place: placeLabel,
    });
    // Search result pages are not canonical and are kept out of the index.
    canonical = null;
    robots = 'noindex,follow';
    crumbs = [{ name: t('breadcrumb.home'), url: '/' }, { name: t('nav.search'), url: '/search' }];
  } else {
    // Sharper, real-data titles and descriptions (see utils/areaSeo.js). A zero
    // ad count is never written, and a title stays short and unique.
    if (loc.category) {
      title = areaSeo.categoryTitle({ category: catLabel, town: loc.cityName, state: loc.stateName, country: loc.countryName, siteName }) + pageLabel;
      metaDescription = areaSeo.categoryDescription({ category: catLabel, town: loc.cityName, state: loc.stateName, country: loc.countryName, adCount: total, siteName });
    } else if (loc.city) {
      title = areaSeo.areaTitle({ town: loc.cityName, state: loc.stateName, stateCode: loc.state, siteName }) + pageLabel;
      metaDescription = areaSeo.areaDescription({
        town: loc.cityName,
        state: loc.stateName,
        adCount: total,
        // The summary is already guarded (a wrong-country one is dropped by the
        // loader), so a description can only ever quote the local article.
        summary: areaHub && areaHub.wiki ? areaHub.wiki.extract : null,
        postcode: areaPostcode,
      });
    } else {
      title = areaSeo.hubTitle({ place: loc.stateName || loc.countryName, siteName }) + pageLabel;
      metaDescription = areaSeo.hubDescription({
        place: loc.stateName || loc.countryName,
        townCount: hub ? (hub.kind === 'towns' ? hub.total : hub.states.length) : 0,
      });
    }
    canonical = absolute(listingUrl(loc));
    const hasFilterQuery = Boolean(
      filters.q ||
        filters.priceMin != null ||
        filters.priceMax != null ||
        sort !== 'recent' ||
        page > 1 ||
        req.query.tq ||
        req.query.letter ||
        (parseInt(req.query.hp, 10) || 1) > 1
    );
    robots = hasFilterQuery ? 'noindex,follow' : 'index,follow';
    crumbs = [{ name: t('breadcrumb.home'), url: '/' }];
    crumbs.push({ name: loc.countryName, url: listingUrl({ country: loc.country }) });
    if (loc.state) crumbs.push({ name: loc.stateName, url: listingUrl({ country: loc.country, state: loc.state }) });
    if (loc.city) crumbs.push({ name: loc.cityName, url: listingUrl({ country: loc.country, state: loc.state, city: loc.city }) });
    if (loc.category) crumbs.push({ name: catLabel, url: listingUrl(loc) });
  }

  // Area pages sit behind a kill-switch. They are noindex unless indexing is
  // enabled AND the page passes THE indexability rule (config/areas.isIndexable,
  // measured by utils/areaIndex so the page, the sitemap and the tests agree).
  // A town that lost its summary to the matching guard is simply not indexable.
  if (rawArea) {
    robots = config.areaPages.indexing && areaIndex.indexable(rawArea)
      ? 'index,follow'
      : 'noindex,follow';
  } else if (!isSearch && loc.category && total === 0) {
    // A category page with no live ads has nothing unique to offer yet.
    robots = 'noindex,follow';
  }

  // Sibling navigation. The current town is never repeated as one of its own.
  const categoryCounts = ads.categoryCounts({ country: loc.country, state: loc.state, city: loc.city });
  const countryObj = getCountry(loc.country);
  const siblingCities = loc.state
    ? countryObj.regions[loc.state].cities
        .map((name) => ({ slug: slugify(name), name }))
        .filter((c) => c.slug !== loc.city)
        // A live count turns a plain city link into a real "where are the ads"
        // answer; zero is left out in the view rather than written.
        .map((c) => ({ ...c, count: areaCtx ? areaCtx.adsFor(loc.state, c.slug) : 0 }))
    : [];

  // "At a glance" (indexable hub pages only): a few short, true facts plus
  // three related-question links. Counts come from this page's own ads and a
  // cached aggregate; nothing is invented, and a zero count is simply omitted.
  let glance = null;
  if (!isSearch) {
    const place = loc.cityName || loc.stateName || loc.countryName;
    const stats = siteStats.locationStats({ country: loc.country, state: loc.state, city: loc.city });
    glance = buildGlance({
      place,
      listings: stats.listings,
      towns: loc.city ? 0 : stats.towns,
      categories: loc.city && !loc.category ? stats.categories : 0,
      inCategory: loc.category ? total : 0,
      category: loc.category ? catLabel : null,
      postHref: `/post/?country=${loc.country}&state=${loc.state || ''}&city=${loc.city || ''}&category=${loc.category || ''}`,
    });
  }

  // Area-page blocks (JOB 2), built only from stored data:
  //   - "At a glance": a few short, true facts; a line with no data is omitted.
  //   - "Popular right now in {Town}": real per-category ad counts, or, for a
  //     town with none, the invitation to be first plus the nearest towns that
  //     DO have ads.
  // Both are hidden entirely when they would be empty.
  let areaBlocks = null;
  if (rawArea) {
    const facts = areaIndex.factsFor(rawArea, areaCtx);
    const adsHere = total; // this page is never a category page (see rawArea)
    const adsNearby = Math.max(0, facts.liveAds - adsHere);
    const info = areaInfo.buildAreaInfo(
      {
        area: rawArea,
        stateName: loc.stateName,
        adsHere,
        adsNearby,
        postcode: areaPostcode,
      },
      { t, tp }
    );
    const popular = areaInfo.buildPopular(rawArea, categoryCounts);
    const fallbackTowns = popular.length ? [] : areaInfo.nearestTownsWithAds(rawArea, areaCtx, 8);
    // Nothing in this town or its neighbours: the state hub is the real next
    // step. Only shown with a measured count of ads elsewhere in the state,
    // and only on an unfiltered page (a keyword/filter miss has its own path).
    const unfiltered = !filters.q && filters.priceMin == null && filters.priceMax == null;
    const stateAds = !total && !fallbackTowns.length && unfiltered
      ? siteStats.locationStats({ country: loc.country, state: loc.state }).listings
      : 0;
    areaBlocks = {
      facts: info.facts,
      popular,
      // Answered from this area's own data (place, count, postcode, neighbours).
      faq: areaInfo.buildAreaFaq(
        {
          area: rawArea,
          postcode: areaPostcode,
          adsHere,
          stateName: loc.stateName,
          countryName: loc.countryName,
        },
        { t, tp }
      ),
      fallbackTowns,
      stateAds,
      stateHref: loc.state ? listingUrl({ country: loc.country, state: loc.state }) : null,
      postHref: `/post/?country=${loc.country}&state=${loc.state || ''}&city=${loc.city || ''}`,
    };
  }

  // A zero-result keyword search should never be a dead end. Offer the same
  // search one level up (state, then country) - but only when that wider page
  // really has matches, so the link is never a second empty page.
  let widen = null;
  if (!isSearch && filters.q && total === 0) {
    const scopes = [];
    if (loc.city && loc.state) scopes.push({ country: loc.country, state: loc.state, place: loc.stateName });
    if (loc.state) scopes.push({ country: loc.country, place: loc.countryName });
    for (const scope of scopes) {
      const wider = ads.searchAds(
        {
          country: scope.country,
          state: scope.state || null,
          city: null,
          category: loc.category,
          q: filters.q,
          priceMin: filters.priceMin,
          priceMax: filters.priceMax,
        },
        { limit: 1, offset: 0, sort }
      );
      if (wider.total > 0) {
        const params = new URLSearchParams({ q: filters.q });
        if (sort !== 'recent') params.set('sort', sort);
        widen = {
          href: `${listingUrl({ country: scope.country, state: scope.state || null, category: loc.category })}?${params.toString()}`,
          total: wider.total,
          place: scope.place,
        };
        break;
      }
    }
  }

  // The real next step when a town has nothing to show: a wanted ad. It is a
  // real category and a real post flow, so the link always works. A town that
  // only exists as an area file (Barmera) is not in the seeded city list, so it
  // goes through the form's "city not listed" path with its name prefilled.
  const wantedCity = loc.city && getCity(loc.country, loc.state, loc.city)
    ? `city=${loc.city}`
    : `city=__other__&city_other=${encodeURIComponent(loc.cityName || '')}`;
  const wantedHref = loc.city
    ? `/post/?country=${loc.country}&state=${loc.state || ''}&${wantedCity}&category=wanted`
    : null;

  // BreadcrumbList always; a Place block on a town page (Country > State > Town)
  // plus an ItemList only when the page actually shows real ads. Every other
  // public listing page (country, state, category) gets a CollectionPage, and a
  // hub also lists the states/towns it indexes, so no page is breadcrumb-only.
  const jsonLd = [breadcrumbJsonLd(crumbs)];
  if (areaHub) {
    const place = placeJsonLd(areaHub, { stateName: loc.stateName, countryName: loc.countryName });
    if (place) jsonLd.push(place);
    const list = itemListJsonLd(
      rows.map((ad) => ({ name: ad.title, url: absolute(adUrl(ad)) })),
      { name: t('area.classifiedsTitle', { area: areaHub.name }) }
    );
    if (list) jsonLd.push(list);
  } else if (!isSearch) {
    jsonLd.push(collectionPageJsonLd({ name: title, description: metaDescription, url: canonical }));
    if (hub) {
      const entries = hub.kind === 'states'
        ? hub.states.map((s) => ({ name: s.name, url: absolute(s.href) }))
        : hub.towns.map((town) => ({ name: town.name, url: absolute(town.href) }));
      const list = itemListJsonLd(entries, {
        name: hub.kind === 'states' ? t('hub.statesTitle') : t('hub.townsTitle'),
      });
      if (list) jsonLd.push(list);
    }
  }
  // FAQPage only when the matching FAQ is really visible on the page.
  if (areaBlocks && areaBlocks.faq && areaBlocks.faq.length) jsonLd.push(faqJsonLd(areaBlocks.faq));

  // Sharing image: the area's own verified Wikimedia photo when it has one,
  // otherwise the site-wide brand card (set by the locals middleware).
  const ogImage = (areaHub && areaHub.photo && areaHub.photo.url) || res.locals.ogImage;
  const ogImageAlt = (areaHub && areaHub.photo)
    ? t('area.photoAlt', { area: areaHub.name })
    : res.locals.ogImageAlt;

  res.render('pages/listing', {
    title,
    metaDescription,
    canonical,
    robots,
    jsonLd,
    ogImage,
    ogImageAlt,
    loc,
    crumbs,
    areaHub,
    hub,
    rows,
    total,
    page,
    totalPages,
    sort,
    baseUrl,
    categoryCounts,
    allCategories: CATEGORIES,
    siblingCities,
    isSearch,
    didYouMean,
    glance,
    areaBlocks,
    widen,
    wantedHref,
  });
}

module.exports = function listingRoutes(app) {
  // Global keyword search (target of the header search box). Registered before
  // the greedy location route so `/search` is not mistaken for a country slug.
  app.get('/search', (req, res) => {
    const loc = locationFromQuery(req.query);
    renderListing(req, res, { loc, baseUrl: '/search', isSearch: true });
  });

  app.get('/:a/:b?/:c?/:d?', (req, res, next) => {
    const segments = [req.params.a, req.params.b, req.params.c, req.params.d].filter(Boolean);
    const loc = resolveLocation(segments);
    if (!loc) {
      // A misspelled town URL ("dickie-beach") 301s once to the real page
      // instead of 404ing; query filters are kept.
      const corrected = correctTownPath(segments);
      if (corrected) {
        const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
        return res.redirect(301, `${corrected}${qs}`);
      }
      return next(); // fall through to 404
    }

    renderListing(req, res, { loc, baseUrl: listingUrl(loc) });
  });
};

// Exposed for the unit test: the town-URL correction is pure route logic.
module.exports.correctTownPath = correctTownPath;
