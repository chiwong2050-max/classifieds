'use strict';

/**
 * Titles and meta descriptions for area, category, state and country pages.
 *
 * Everything is built from real data. The rules (from the site brief):
 *   - Area title:    "{Town}, {ST} Classifieds - Free Local Ads | {siteName}"
 *   - Category page: "{Category} in {Town}, {State} | {siteName}"
 *   - Hub title:     "Free local ads in {State or Country} | {siteName}"
 *   - Description:   "Post and browse free local ads and local classifieds in
 *                    {place}." then, ONLY when there are real ads, "{N} ads
 *                    right now." ("1 ad right now." for a single one) then,
 *                    when a verified Wikipedia summary exists AND its first
 *                    sentence fits whole, that sentence - never a fragment cut
 *                    mid-phrase.
 *
 * A description never says "0 ads" or "Browse 0 classified ads": a zero count
 * is simply left out. Titles stay short - the whole string is kept to a
 * preferred 62 characters and never exceeds the hard maximum (unit-tested).
 */

const TITLE_TARGET = 62; // preferred maximum for the whole <title>
const TITLE_HARD_MAX = 70; // never exceeded
const DESC_MAX = 160;

const collapse = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** First sentence of a text (or the whole text when there is no full stop). */
function firstSentence(text) {
  const t = collapse(text);
  if (!t) return '';
  const match = t.match(/^(.+?[.!?])(?:\s|$)/);
  return collapse(match ? match[1] : t);
}

/** Cut text at a word boundary to at most `max` characters. */
function trimWords(text, max) {
  const t = collapse(text);
  if (t.length <= max) return t;
  const slice = t.slice(0, max);
  const cut = slice.lastIndexOf(' ');
  const base = cut > max * 0.5 ? slice.slice(0, cut) : slice;
  return base.replace(/[\s,;:.!?-]+$/, '');
}

/** Compose "lead place | siteName", shortening the place if it gets too long. */
function composeTitle(lead, place, siteName) {
  const clean = collapse(place);
  const full = `${lead} ${clean} | ${siteName}`;
  if (full.length <= TITLE_TARGET) return full;
  // Drop a trailing ", State" when that is what pushes it over.
  const shortPlace = clean.split(',')[0].trim() || clean;
  const short = `${lead} ${shortPlace} | ${siteName}`;
  if (short.length <= TITLE_TARGET) return short;
  // Last resort: clip the place so the whole title fits the hard maximum.
  const room = TITLE_HARD_MAX - lead.length - ` | ${siteName}`.length - 2;
  return `${lead} ${trimWords(shortPlace, Math.max(1, room))} | ${siteName}`;
}

/** "Town, State" when both are known, else whichever we have. */
function placeOf(town, state) {
  if (town && state) return `${town}, ${state}`;
  return town || state || '';
}

/**
 * A town page title that says what the page is:
 *   "Bruthen, VIC Classifieds - Free Local Ads | ListNear Australia"
 * The state code is only used when it really is a short code (VIC, NSW, CA),
 * never a long region slug uppercased. The place is dropped, then trimmed, when
 * the whole title would get too long.
 */
function areaTitle({ town, state, stateCode, siteName }) {
  const name = collapse(town) || collapse(state);
  const code = collapse(stateCode).toUpperCase();
  const tail = siteName ? ` | ${collapse(siteName)}` : '';
  const place = name && code && code.length <= 3 ? `${name}, ${code}` : name;
  // Keep the state code as long as possible: "Eight Mile Plains, QLD
  // Classifieds" is more useful than dropping "QLD" to fit the brand.
  const leads = [
    place && `${place} Classifieds - Free Local Ads`,
    place && `${place} Local Classifieds`,
    place && `${place} Classifieds`,
    name && `${name} Classifieds - Free Local Ads`,
    name && `${name} Classifieds`,
  ].filter(Boolean);
  for (const lead of leads) {
    if (`${lead}${tail}`.length <= TITLE_TARGET) return `${lead}${tail}`;
  }
  // Last resort: trim the place so the whole title still stays short.
  const suffix = ` Classifieds${tail}`;
  return `${trimWords(name || 'Local', Math.max(1, TITLE_TARGET - suffix.length))}${suffix}`;
}

/**
 * A category page title, per the brief:
 *   "Jobs in Launceston, Tasmania - free local ads | ListNear Australia"
 * Unique per category + place, kept short, and never over the hard maximum.
 */
function categoryTitle({ category, town, state, country, siteName }) {
  const cat = collapse(category);
  const place = collapse(placeOf(town, state) || country || '');
  const tail = `- free local ads | ${siteName}`;
  let title = `${cat} in ${place} ${tail}`;
  if (title.length <= TITLE_HARD_MAX) return title;
  // Drop a trailing ", State" when that is what pushes it over.
  const shortPlace = place.split(',')[0].trim() || place;
  title = `${cat} in ${shortPlace} ${tail}`;
  if (title.length <= TITLE_HARD_MAX) return title;
  // Last resort: clip the place so the whole title fits the hard maximum.
  const room = TITLE_HARD_MAX - `${cat} in  ${tail}`.length;
  return `${cat} in ${trimWords(shortPlace, Math.max(1, room))} ${tail}`;
}

function hubTitle({ place, siteName }) {
  return composeTitle('Free local ads in', place || '', siteName);
}

/** "1 ad right now." for a single ad, "N ads right now." otherwise. */
function adsRightNow(count) {
  const n = Number(count);
  return `${n} ${n === 1 ? 'ad' : 'ads'} right now.`;
}

/**
 * Lead + optional real ad count + optional verified summary sentence.
 * The Wikipedia sentence is only added when it fits whole: a sentence cut at a
 * word boundary can still stop mid-phrase ("...on the Great Alpine Road"), so
 * an oversized one is left out instead.
 */
function buildDescription({ place, adCount, summary, postcode }) {
  // The postcode is real, guarded data and helps a suburb query; it is only
  // added when the caller actually knows it.
  const where = postcode ? `${place} (postcode ${postcode})` : place;
  // "near you" matches the local intent of a town query ("carlisle near me")
  // without stuffing the exact phrase, and stays true for every area page.
  let desc = `Post and browse free local ads and local classifieds near you in ${where}.`;
  if (Number(adCount) > 0) desc += ` ${adsRightNow(adCount)}`;
  const sentence = firstSentence(summary);
  if (sentence && /[.!?]$/.test(sentence)) {
    const room = DESC_MAX - desc.length - 1;
    if (sentence.length <= room) desc += ` ${sentence}`;
  }
  if (desc.length > DESC_MAX) desc = trimWords(desc, DESC_MAX);
  return /[.!?]$/.test(desc) ? desc : `${desc.replace(/[\s,;:-]+$/, '')}.`;
}

function areaDescription({ town, state, adCount, summary, postcode }) {
  return buildDescription({ place: placeOf(town, state), adCount, summary, postcode });
}

function categoryDescription({ category, town, state, country, adCount, siteName }) {
  const place = placeOf(town, state) || country || '';
  let desc = `Post and browse free ${String(category || '').toLowerCase()} ads in ${place}.`;
  if (Number(adCount) > 0) desc += ` ${adsRightNow(adCount)}`;
  desc += ` Every ad is reviewed on ${siteName}.`;
  return desc.length > DESC_MAX ? trimWords(desc, DESC_MAX) : desc;
}

function hubDescription({ place, townCount }) {
  let desc = `Post and browse free local ads in ${place}.`;
  if (Number(townCount) > 0) desc += ` ${Number(townCount)} towns and suburbs to explore.`;
  return desc.length > DESC_MAX ? trimWords(desc, DESC_MAX) : desc;
}

module.exports = {
  areaTitle,
  areaDescription,
  categoryTitle,
  categoryDescription,
  hubTitle,
  hubDescription,
  firstSentence,
  trimWords,
  TITLE_TARGET,
  TITLE_HARD_MAX,
  DESC_MAX,
};
