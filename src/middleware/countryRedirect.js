'use strict';

/**
 * Wrong-host country redirect.
 *
 * Each country's pages live only on that country's own host (AU on
 * au.listnear.app, US on the apex, every other country on its configured
 * subdomain). Because the location catalogue is scoped to the *active* market,
 * a country path that arrives on the wrong host (e.g. listnear.app/au/vic/...)
 * would otherwise 404 even though the page really exists one host away.
 *
 * This middleware runs right after the market is resolved and, when the first
 * path segment names a *different* country than the active market, answers a
 * single permanent (301) redirect to the same path on that country's canonical
 * host. The query string is dropped (a redirect target only ever carries the
 * clean path), and the redirect is always exactly one hop: on the canonical
 * host the first segment matches the active country, so this middleware lets
 * the request through.
 *
 *   listnear.app/au/vic/bruthen/  -> 301 -> au.listnear.app/au/vic/bruthen/
 *   listnear.app/au/              -> 301 -> au.listnear.app/
 *   au.listnear.app/us/ca/...     -> 301 -> listnear.app/us/ca/...
 *
 * Anything that is not a two-letter country prefix (every app route such as
 * /search, /post, /admin, /browse, /faq, /api, ...) and any genuinely unknown
 * path is left untouched, so unknown paths still reach the helpful 404 page.
 */

const config = require('../config');
const { getCountry } = require('../config/countries');

// A leading `/<cc>` (two lowercase letters followed by a slash or the end).
const COUNTRY_PREFIX = /^\/([a-z]{2})(?=\/|$)/;

// First segments that are app namespaces, never countries, even though a
// matching country code exists (e.g. the ad-detail namespace `/ad/<id>/<slug>`
// vs. Andorra's `ad`). Kept tiny and explicit.
const RESERVED_FIRST_SEGMENT = new Set(['ad']);

/** 301 a foreign-country path to that country's own host, else pass through. */
function countryRedirect(req, res, next) {
  // Only safe, idempotent methods are redirected; a form POST never is.
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  // Only a normal, host-resolved market can be "the wrong host".
  if (req.marketState !== 'ok' || !req.market) return next();

  const match = COUNTRY_PREFIX.exec(req.path);
  if (!match) return next();

  const cc = match[1];
  if (RESERVED_FIRST_SEGMENT.has(cc)) return next();

  const target = getCountry(cc);
  // Redirect only to a real, enabled market with its own canonical host.
  if (!target || !target.enabled) return next();

  const targetHost = target.url;
  // Same host as the active market: this is the right place, serve normally.
  if (targetHost === config.site.url) return next();

  // A bare country path (/au or /au/) lands on that country's home page; any
  // deeper path is preserved as-is.
  const bare = req.path === `/${cc}` || req.path === `/${cc}/`;
  return res.redirect(301, bare ? `${targetHost}/` : `${targetHost}${req.path}`);
}

module.exports = { countryRedirect };
