'use strict';

/**
 * Small, dependency-free fuzzy-matching helpers shared by the typo-tolerant
 * search and the duplicate-listing check.
 *
 * `normalize` folds a display string to a comparable form (lowercase, accents
 * stripped, punctuation collapsed). `levenshtein` and `similarity` give a
 * cheap edit-distance score used to judge "close enough".
 */

/** Fold a value to a lowercase, accent-free, single-spaced word form. */
function normalize(value) {
  return String(value == null ? '' : value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Classic Levenshtein edit distance between two strings. */
function levenshtein(a, b) {
  const s = String(a == null ? '' : a);
  const t = String(b == null ? '' : b);
  const m = s.length;
  const n = t.length;
  if (!m) return n;
  if (!n) return m;

  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n];
}

/**
 * Similarity in the range 0..1 (1 = identical). Two empty strings count as a
 * perfect match so callers never divide by zero.
 */
function similarity(a, b) {
  const s = String(a == null ? '' : a);
  const t = String(b == null ? '' : b);
  const max = Math.max(s.length, t.length);
  if (max === 0) return 1;
  return 1 - levenshtein(s, t) / max;
}

/**
 * The single closest item to `query`, or null when nothing is close enough.
 *
 * Used to turn a misspelled URL segment ("dickie-beach") into the real one
 * ("dicky-beach"). `key` reads the comparable string from each item. A tie
 * between two different items is treated as no match - guessing between two
 * real places would send the visitor to the wrong page.
 *
 * @param {string} query raw user input
 * @param {Array} items candidates (strings, or objects read through `key`)
 * @param {{minScore?: number, key?: (item: any) => string}} [options]
 * @returns {{item: any, score: number} | null}
 */
function closestMatch(query, items, { minScore = 0.8, key = (item) => item } = {}) {
  const q = normalize(query);
  if (!q || !Array.isArray(items)) return null;

  let best = null;
  let bestScore = 0;
  let ambiguous = false;
  for (const item of items) {
    const score = similarity(q, normalize(key(item)));
    if (score > bestScore) {
      bestScore = score;
      best = item;
      ambiguous = false;
    } else if (best !== null && score === bestScore && key(item) !== key(best)) {
      ambiguous = true;
    }
  }
  if (best === null || ambiguous || bestScore < minScore) return null;
  return { item: best, score: bestScore };
}

module.exports = { normalize, levenshtein, similarity, closestMatch };
