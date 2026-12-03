'use strict';

/**
 * "Did you mean" support for search.
 *
 * The market's seeded city list is the vocabulary we can correct against, so a
 * one-letter typo such as "melborne" still finds Melbourne. We only ever return
 * a *real* place name from the catalogue - never a made-up one - and the caller
 * only offers it when the original query matched nothing, so exact postcode,
 * town and title searches keep working unchanged.
 */

const { allCities } = require('../config/locations');
const { normalize, similarity } = require('./fuzzy');

// Minimum similarity for a suggestion to be worth offering. One edit on a
// nine-letter city ("melborne" -> "melbourne") scores about 0.89, so 0.8 sits
// comfortably below a genuine single-character slip while still ignoring noise.
const MIN_SCORE = 0.8;

/**
 * Find the closest seeded city name to a search query.
 * @param {string} query raw user input
 * @returns {{ suggestion: string, score: number } | null} the place name to
 *   suggest, or null when nothing is close enough (or it already matches).
 */
function suggestPlace(query) {
  const q = normalize(query);
  if (!q) return null;

  let best = null;
  let bestScore = 0;
  for (const city of allCities()) {
    const score = similarity(q, normalize(city.cityName));
    if (score > bestScore) {
      bestScore = score;
      best = city.cityName;
    }
  }

  if (!best || bestScore < MIN_SCORE) return null;
  if (normalize(best) === q) return null; // already the exact place name
  return { suggestion: best, score: bestScore };
}

module.exports = { suggestPlace, MIN_SCORE };
