'use strict';

/**
 * Area-page blocks built only from stored data.
 *
 *   - "At a glance": a few short, true facts (population, region, postcode,
 *     distance to the nearest town, live ads here and nearby, nearby-town
 *     count). Every line is hidden when its data is missing - nothing is
 *     placeholder and "0" is never written.
 *   - "Popular right now in {Town}": the real ad counts per category, hidden
 *     when empty. For a town with no ads, an invitation to be the first plus
 *     the nearest towns that DO have ads.
 *
 * Coordinates, distances, population and postcodes all come from the validated
 * area data (see config/areas.js). The ad counts are measured by the caller or
 * looked up here; a missing count is simply zero.
 */

const config = require('../config');
const ads = require('../db/ads');
const areas = require('../config/areas');
const { getCategory } = require('../config/categories');
const { getCity } = require('../config/locations');

const num = (n) => {
  try {
    return new Intl.NumberFormat(config.site.locale).format(n);
  } catch {
    return String(n);
  }
};

/** The nearest real neighbour by distance (smallest positive km), or null. */
function nearestTown(area) {
  let best = null;
  for (const near of area.nearby || []) {
    if (!near || near.slug === area.slug) continue;
    if (!Number.isFinite(near.km) || near.km <= 0) continue;
    if (!best || near.km < best.km) best = near;
  }
  return best;
}

/**
 * "At a glance" facts for one area page. `t`/`tp` resolve the market language.
 * @returns {{facts: string[]}} always an object; `facts` may be empty.
 */
function buildAreaInfo({ area, stateName, adsHere, adsNearby, postcode }, { t, tp }) {
  const facts = [];
  if (area.population && Number.isFinite(area.population.value) && area.population.value > 0) {
    facts.push(
      t('areaInfo.population', {
        value: num(area.population.value),
        year: area.population.year ? ` (${area.population.year})` : '',
      })
    );
  }
  // The local government area (or county) is the more useful "Region" fact;
  // the state is already in the title and the breadcrumbs. Fall back to it.
  const region = area.lga || area.county || stateName;
  if (region) facts.push(t('areaInfo.region', { region }));
  if (postcode) facts.push(t('areaInfo.postcode', { postcode }));
  const nearest = nearestTown(area);
  if (nearest) {
    facts.push(t('areaInfo.nearest', { name: nearest.name, km: nearest.km, unit: config.site.distanceUnit }));
  }
  if (Number(adsHere) > 0) facts.push(tp('areaInfo.adsHere', Number(adsHere), { town: area.name }));
  if (Number(adsNearby) > 0) facts.push(tp('areaInfo.adsNearby', Number(adsNearby), { unit: config.site.distanceUnit }));
  const nearbyCount = (area.nearby || []).filter((n) => n && n.slug !== area.slug).length;
  if (nearbyCount > 0) facts.push(tp('areaInfo.nearbyTowns', nearbyCount));
  return { facts };
}

/**
 * Short FAQs for one area, answered only from stored data: where the town is
 * (state, country, guarded postcode), the live ad count, the nearest suburbs
 * with their real distances, and how posting works. Nothing is invented - a
 * question whose data is missing is simply left out, so an area with no
 * postcode/nearby list gets fewer items.
 * @returns {Array<{question:string, answer:string}>} at most four items.
 */
function buildAreaFaq({ area, postcode, adsHere, stateName, countryName }, { t, tp }) {
  if (!area) return [];
  const items = [];
  const count = Number(adsHere) || 0;

  // "Where is {area}?" is the place query a visitor actually types
  // ("bayles victoria australia"), answered from the real state/country names
  // and the guarded postcode. Without a state/country the postcode question
  // stands alone instead.
  const where = [stateName, countryName].filter(Boolean).join(', ');
  if (where) {
    items.push({
      question: t('areaFaq.qWhere', { area: area.name }),
      answer: postcode
        ? t('areaFaq.aWherePostcode', { area: area.name, where, postcode })
        : t('areaFaq.aWhere', { area: area.name, where }),
    });
  } else if (postcode) {
    items.push({
      question: t('areaFaq.qPostcode', { area: area.name }),
      answer: t('areaFaq.aPostcode', { area: area.name, postcode }),
    });
  }

  items.push({
    question: t('areaFaq.qAds', { area: area.name }),
    answer: count > 0
      ? tp('areaFaq.aAds', count, { area: area.name })
      : t('areaFaq.aNoAds', { area: area.name }),
  });

  // Nearest suburbs: one per slug, closest first, four at most.
  const seen = new Set([area.slug]);
  const near = [];
  const sorted = (area.nearby || [])
    .filter((n) => n && n.name && n.slug && Number.isFinite(n.km) && n.km >= 0)
    .sort((a, b) => a.km - b.km);
  for (const n of sorted) {
    if (seen.has(n.slug)) continue;
    seen.add(n.slug);
    near.push(n);
    if (near.length === 4) break;
  }
  if (near.length) {
    const parts = near.map((n) => t('areaFaq.nearbyItem', { name: n.name, km: n.km }));
    const list = parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')} ${t('common.and')} ${parts[parts.length - 1]}`;
    items.push({
      question: t('areaFaq.qNearby', { area: area.name }),
      answer: t(near.length === 1 ? 'areaFaq.aNearbyOne' : 'areaFaq.aNearby', { list }),
    });
  }

  items.push({
    question: t('areaFaq.qPost', { area: area.name }),
    answer: t('areaFaq.aPost', { area: area.name, siteName: config.site.name }),
  });

  return items.slice(0, 4);
}

/**
 * Real ad counts per category for a town, newest-count first. Returns [] when
 * the town has no live ads (the caller then shows the "be the first" block).
 */
function buildPopular(area, categoryCounts = {}) {
  const items = [];
  for (const [slug, count] of Object.entries(categoryCounts || {})) {
    if (!count) continue;
    const cat = getCategory(slug);
    if (!cat) continue;
    items.push({
      slug,
      name: cat.name,
      count,
      href: `/${area.country}/${area.state}/${area.slug}/${slug}/`,
    });
  }
  items.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return items;
}

/** A town link only when it actually has a page (seeded city or area file). */
function townHref(country, state, slug) {
  const has = getCity(country, state, slug) || areas.loadArea(country, state, slug);
  return has ? `/${country}/${state}/${slug}/` : null;
}

/**
 * The nearest towns that DO have live ads (up to `limit`), by distance.
 * Used by the empty-town fallback so a new town still links onward.
 */
function nearestTownsWithAds(area, ctx = null, limit = 8) {
  const withKm = (area.nearby || [])
    .filter((n) => n && n.slug !== area.slug && Number.isFinite(n.km))
    .sort((a, b) => a.km - b.km);
  const out = [];
  for (const near of withKm) {
    const count = ctx ? ctx.adsFor(area.state, near.slug) : ads.countByLocation(area.country, area.state, near.slug);
    if (!count) continue;
    const href = townHref(area.country, area.state, near.slug);
    if (!href) continue;
    out.push({ name: near.name, slug: near.slug, km: near.km, count, href });
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = { buildAreaInfo, buildAreaFaq, buildPopular, nearestTownsWithAds, nearestTown };
