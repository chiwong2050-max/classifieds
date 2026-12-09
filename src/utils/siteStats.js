'use strict';

/**
 * Short-lived cache for placeholder-independent "At a glance" statistics.
 *
 * A hub page shows a couple of real database counts. Those counts are cheap but
 * not free, so we compute them at most once per TTL per market + place and
 * serve the cached value on every other request. The cache is keyed by market
 * because one process serves every country from its own database.
 */

const config = require('../config');
const ads = require('../db/ads');

const TTL_MS = 10 * 60 * 1000;
const cache = new Map();

/** Cached active-ad counts for a place (see db/ads.locationStats). */
function locationStats(params = {}) {
  const key = [config.site.key, params.country, params.state, params.city].join('|');
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = ads.locationStats(params);
  cache.set(key, { at: now, value });
  return value;
}

module.exports = {
  locationStats,
  _clear: () => cache.clear(),
};
