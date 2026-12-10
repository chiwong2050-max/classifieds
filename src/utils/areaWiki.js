'use strict';

/**
 * Wikipedia <-> area matching guard.
 *
 * A Wikipedia summary is shown for a town/suburb ONLY when it really is about
 * that place. Articles are matched to places by name, which is how a town's
 * namesake in another country ends up on the page (e.g. /au/vic/hamilton/
 * showing the Hamilton, Georgia, United States article).
 *
 * This module is the single shared gate, used at build time
 * (`scripts/areas/lib.js`), at enrich time (`scripts/enrich-areas.js`) and
 * again at render time (`src/config/areas.js`).
 *
 * A candidate is accepted only when at least one of these is true:
 *   (a) the article's coordinates are within MIN_KM of the area's coordinates;
 *   (b) the GeoNames record carries the same Wikipedia article;
 *   (c) the summary text names the area's own country AND (for countries that
 *       have states/regions in our data) its own state or region.
 * A summary that names any DIFFERENT country is rejected outright.
 *
 * Nothing is invented and nothing is guessed: with no evidence, a candidate is
 * rejected, so the area simply shows no summary or photo.
 */

const { normalize } = require('./fuzzy');
const { getCountry } = require('../config/countries');
const REGIONS = require('../config/regions');

// A candidate article must be this close to the area to be accepted by (a).
const MIN_KM = 25;

// Adjectival and short forms a summary may use instead of the full country
// name. Only real, unambiguous forms (nothing invented). The full country name
// from countries.js is always included as well.
const ALIASES = {
  us: ['united states of america', 'usa', 'u s', 'u s a', 'america', 'american'],
  au: ['australian', 'aussie'],
  gb: ['uk', 'u k', 'great britain', 'britain', 'british', 'england', 'english', 'scotland', 'scottish', 'wales', 'welsh'],
  ca: ['canadian'],
  ie: ['eire', 'irish'],
  nz: ['aotearoa'],
  za: ['south african'],
  in: ['indian'],
  cn: ['chinese'],
  jp: ['japanese'],
  de: ['german'],
  fr: ['french'],
  it: ['italian'],
  es: ['spanish'],
  br: ['brazilian'],
  mx: ['mexican'],
  nl: ['dutch'],
  ph: ['filipino'],
  sg: ['singaporean'],
  my: ['malaysian'],
  id: ['indonesian'],
  th: ['thai'],
  vn: ['vietnamese'],
  kr: ['korean'],
  ru: ['russian'],
  pl: ['polish'],
  pt: ['portuguese'],
  gr: ['greek'],
  tr: ['turkish'],
  ar: ['argentine', 'argentinian'],
  ch: ['swiss'],
  at: ['austrian'],
  se: ['swedish'],
  no: ['norwegian'],
  dk: ['danish'],
  fi: ['finnish'],
  ng: ['nigerian'],
  ke: ['kenyan'],
  pk: ['pakistani'],
  bd: ['bangladeshi'],
  lk: ['sri lankan'],
  np: ['nepalese', 'nepali'],
};

const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/** Great-circle distance in km between two {lat, lng} points. */
function haversineKm(a, b) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Precompute the searchable terms for each known country.
const TERMS = new Map();
for (const country of require('../config/countries').COUNTRIES) {
  const terms = new Set();
  const name = normalize(country.name);
  if (name) terms.add(name);
  for (const alias of ALIASES[country.code] || []) {
    const a = normalize(alias);
    if (a) terms.add(a);
  }
  if (terms.size) TERMS.set(country.code, [...terms]);
}

/** Normalised state/region names we hold for a country (may be empty). */
function regionNameSet(country) {
  const regions = REGIONS[String(country || '').toLowerCase()] || {};
  const out = new Set();
  for (const region of Object.values(regions)) {
    const name = normalize(region && region.name);
    if (name) out.add(name);
  }
  return out;
}

/** Display name of one state/region slug, or null. */
function regionName(country, state) {
  const regions = REGIONS[String(country || '').toLowerCase()] || {};
  const region = regions[String(state || '').toLowerCase()];
  return (region && region.name) || null;
}

/**
 * Which countries a text names. A term that appears only as part of one of the
 * area's own state/region names is ignored for other countries, so a correct
 * summary is never rejected: e.g. "Georgia" the US state vs. the country
 * Georgia, or "Wales" inside the Australian state name "New South Wales".
 * @returns {Set<string>} lower-case ISO codes
 */
function mentionedCountries(text, ownCountry = null) {
  const padded = ` ${normalize(text)} `;
  const own = ownCountry ? String(ownCountry).toLowerCase() : null;
  const ownRegions = own ? regionNameSet(own) : null;
  // A copy of the text with the area's own region names removed whole, so a
  // word that only occurs inside one of them ("wales" in "new south wales")
  // is not mistaken for a mention of a different country. Own-country terms
  // are still matched against the untouched text.
  let withoutOwnRegions = padded;
  if (ownRegions) {
    for (const region of ownRegions) {
      withoutOwnRegions = withoutOwnRegions.split(` ${region} `).join(' ');
    }
  }
  const found = new Set();
  for (const [code, terms] of TERMS) {
    const haystack = code === own ? padded : withoutOwnRegions;
    for (const term of terms) {
      if (haystack.includes(` ${term} `)) {
        found.add(code);
        break;
      }
    }
  }
  return found;
}

/** True when the text names a country other than the area's own country. */
function namesOtherCountry(text, country, state = null) {
  const own = String(country || '').toLowerCase();
  if (!text || !own || !getCountry(own)) return false;
  const mentioned = mentionedCountries(text, own);
  // Admin fix 8 Dec 2026: a text that explicitly names the area's OWN country
  // (e.g. "New South Wales, Australia") or own state is about the right place.
  // An incidental word ("New England Highway", "Welsh village", "French for
  // boat") must not make it "wrong country". Only text that names another
  // country and never names the own country/state is provably wrong.
  if (mentioned.has(own)) return false;
  const stateName = state ? regionName(own, state) : null;
  if (stateName && ` ${normalize(text)} `.includes(` ${normalize(stateName)} `)) return false;
  for (const code of mentioned) {
    if (code !== own) return true;
  }
  return false;
}

/** Article title from a Wikipedia URL (decoded, underscores -> spaces). */
function articleTitleFromUrl(url) {
  const match = String(url || '').match(/\/wiki\/([^?#]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]).replace(/_/g, ' ').trim();
  } catch {
    return match[1].replace(/_/g, ' ').trim();
  }
}

/** True when a GeoNames wikipedia field points at the same article. */
function matchesGeonamesArticle(summary, geonamesWiki) {
  if (!summary || !geonamesWiki) return false;
  // The hint may be a URL, a "<lang>:<Title>" id or a bare title.
  const hint = String(geonamesWiki).replace(/^[a-z-]+:/i, '').replace(/_/g, ' ').trim();
  if (!hint) return false;
  const title = articleTitleFromUrl(summary.url) || String(summary.title || '').trim();
  if (!title) return false;
  return normalize(hint) === normalize(title);
}

/**
 * Decide whether a Wikipedia summary may be used for an area.
 * @param {{extract?:string,title?:string,url?:string}} summary
 * @param {object} ctx  { country, state, stateName?, areaLat?, areaLng?,
 *                        wikiLat?, wikiLng?, geonamesWiki? }
 * @returns {{ok:boolean, reason:string}}
 */
function matchSummary(summary, ctx = {}) {
  const extract = String((summary && summary.extract) || '').trim();
  const ownCountry = String(ctx.country || '').toLowerCase();
  if (!extract) return { ok: false, reason: 'empty' };
  if (!ownCountry || !getCountry(ownCountry)) return { ok: false, reason: 'unknown-country' };

  const ownRegions = regionNameSet(ownCountry);
  const mentioned = mentionedCountries(extract, ownCountry);

  // Hard rule: a summary that names a different country is never used - unless
  // it also names the own country (then rule (c) below still needs the own
  // state, so an incidental "New England Highway" does not reject a good one).
  if (!mentioned.has(ownCountry)) {
    for (const code of mentioned) {
      if (code !== ownCountry) return { ok: false, reason: `wrong-country:${code}` };
    }
  }

  // (a) coordinates within MIN_KM of the area.
  if (finite(ctx.areaLat) && finite(ctx.areaLng) && finite(ctx.wikiLat) && finite(ctx.wikiLng)) {
    if (haversineKm({ lat: ctx.areaLat, lng: ctx.areaLng }, { lat: ctx.wikiLat, lng: ctx.wikiLng }) <= MIN_KM) {
      return { ok: true, reason: 'coords' };
    }
  }

  // (b) the GeoNames record carries the same article.
  if (matchesGeonamesArticle(summary, ctx.geonamesWiki)) return { ok: true, reason: 'geonames' };

  // (c) the summary names the own country and (where states exist) own state.
  if (mentioned.has(ownCountry)) {
    if (!ownRegions.size) return { ok: true, reason: 'text-country' };
    const stateName = ctx.stateName || regionName(ownCountry, ctx.state);
    if (stateName) {
      const padded = ` ${normalize(extract)} `;
      if (padded.includes(` ${normalize(stateName)} `)) return { ok: true, reason: 'text-state' };
    }
  }
  return { ok: false, reason: 'unverified' };
}

module.exports = {
  MIN_KM,
  haversineKm,
  matchSummary,
  namesOtherCountry,
  mentionedCountries,
  regionName,
  regionNameSet,
  articleTitleFromUrl,
  matchesGeonamesArticle,
};
