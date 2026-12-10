'use strict';

/**
 * One place that turns an area into the counts the indexability rule needs.
 *
 * `config/areas.isIndexable` is the rule; this module measures the facts for it
 * so the area page, the category page, the sitemap and the tests all decide the
 * same way. Two entry points:
 *   - `buildContext(country)` for a whole country (the sitemap): one aggregate
 *     ad-count query plus the cached per-state town index, reused for every
 *     area so listing thousands of areas stays cheap.
 *   - `factsFor(area)` / `indexable(area)` for a single page (no context).
 *
 * Nothing here is guessed: a missing count is simply zero.
 */

const ads = require('../db/ads');
const areas = require('../config/areas');

/** The area plus every nearby town within 15 km (deduped, current area first). */
function citiesWithin15km(area) {
  const cities = [area.slug];
  for (const near of area.nearby || []) {
    if (near && near.slug !== area.slug && Number.isFinite(near.km) && near.km > 0 && near.km <= 15) {
      cities.push(near.slug);
    }
  }
  return [...new Set(cities)];
}

/** Build a reusable per-country context so the sitemap never queries per area. */
function buildContext(country) {
  const cityAds = new Map();
  for (const row of ads.distinctActiveLocations()) {
    if (row.country !== country) continue;
    cityAds.set(`${row.state}/${row.city}`, row.n);
  }
  const indexes = new Map();
  return {
    adsFor(state, city) {
      return cityAds.get(`${state}/${city}`) || 0;
    },
    indexFor(state) {
      if (!indexes.has(state)) indexes.set(state, areas.stateIndex(country, state));
      return indexes.get(state);
    },
  };
}

/**
 * Measure the facts JOB 2's rule needs for one area. When `ctx` is given (the
 * sitemap) counts come from its single aggregate query; otherwise they are
 * looked up directly for this one area (a handful of town counts at most).
 * @returns {{ liveAds:number, businesses:number, richNearbyTowns:number }}
 */
function factsFor(area, ctx = null) {
  let liveAds = 0;
  for (const city of citiesWithin15km(area)) {
    liveAds += ctx
      ? ctx.adsFor(area.state, city)
      : ads.countByLocation(area.country, area.state, city);
  }
  const indexEntries = ctx ? ctx.indexFor(area.state) : areas.stateIndex(area.country, area.state);
  return {
    liveAds,
    businesses: (area.businesses || []).length,
    richNearbyTowns: areas.richNearbyTownCount(area, indexEntries),
  };
}

/** The single indexability decision, measured. */
function indexable(area, ctx = null) {
  if (!area) return false;
  return areas.isIndexable(area, factsFor(area, ctx));
}

module.exports = { buildContext, factsFor, indexable, citiesWithin15km };
