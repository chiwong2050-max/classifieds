'use strict';

/**
 * Cross-app funnel feed (https://tezza.dev/network.json).
 *
 * The footer's "Our other free apps" strip is driven by this feed, so the
 * 3-5 same-topic sister apps for the current host update themselves daily
 * without a redeploy. The feed is fetched SERVER-SIDE only: the browser
 * never contacts tezza.dev (the CSP allows 'self' connections), no script
 * or client fetch is added to any page, and the strip stays plain
 * server-rendered HTML.
 *
 *   - `start()` (called by the server entry) loads the saved copy from disk
 *     and refreshes it in the background at most once every 24 hours. A
 *     failed refresh retries after ten minutes; a request is never blocked
 *     and a failure never throws.
 *   - Every good copy is kept both in memory and on disk
 *     (`data/network-feed.json`, written atomically), so a restart answers
 *     from the saved copy while the first background refresh runs.
 *   - `sisterAppsFor(site)` is synchronous: it reads only the last good
 *     copy and returns null when there is none, so the caller can fall
 *     back to its own static list. Results are validated, capped at five
 *     links, never include the site itself (nor one of its own sibling
 *     markets, which the footer switcher already links) and never include
 *     a blocked host.
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');

const DEFAULT_FEED_URL = 'https://tezza.dev/network.json';
// The feed is rebuilt daily; refresh the saved copy at most once a day.
const TTL_MS = 24 * 60 * 60 * 1000;
// A failed fetch (offline, 5xx, bad JSON) retries soon instead of waiting a day.
const RETRY_MS = 10 * 60 * 1000;
// Never let a hung request hold anything open.
const FETCH_TIMEOUT_MS = 8000;
// Footer strip limit: 3-5 sister apps, never more.
const MAX_SISTERS = 5;
// Hard safety net: hosts this site must never link, whatever the feed says.
// The feed already excludes dead, parked and AdSense-review sites; this
// guarantees the rule even if that ever changes.
const BLOCKED_HOSTS = new Set([
  'listenaudio.app',
  'localaus.xyz',
  'ausstay.app',
  'aussiefinder.app',
  'localaus.app',
  'neighborlocal.com',
  'localeventfinder.com',
]);

// A usable hostname: lowercase labels separated by dots, no port, no scheme.
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// Last good copy: { savedAt, sites, aliases } (see normaliseFeed).
let cache = null;
let timer = null;
let inFlight = null;

/** Feed URL; `NETWORK_FEED_URL` overrides it (tests, local runs). */
function feedUrl() {
  return process.env.NETWORK_FEED_URL || DEFAULT_FEED_URL;
}

/**
 * Where the last good copy is saved so a restart serves it immediately.
 * With DB_DIR set (tests, throwaway runs) it sits beside that database so
 * the real `data/` directory is never written.
 */
function cacheFile() {
  if (process.env.NETWORK_FEED_CACHE) return path.resolve(config.root, process.env.NETWORK_FEED_CACHE);
  if (process.env.DB_DIR) return path.join(path.resolve(process.env.DB_DIR), 'network-feed.json');
  return path.resolve(config.root, 'data/network-feed.json');
}

/** Validate a host string, or null when it is not a usable hostname. */
function cleanHost(value) {
  const host = String(value || '').trim().toLowerCase().replace(/:\d+$/, '');
  return HOST_RE.test(host) ? host : null;
}

/** Host of a URL, or null when it is not a usable absolute URL. */
function hostOfUrl(url) {
  try {
    return cleanHost(new URL(url).host);
  } catch {
    return null;
  }
}

/** Single-line text with a length cap, or '' when absent. */
function cleanText(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : '';
}

/**
 * Normalise a raw feed document into { sites, aliases }, keeping only the
 * per-host sister lists and the host aliases (the big catalogue is not
 * needed). Every host and text field is re-validated, so a malformed feed
 * can never inject a bad link or markup into a page. Returns null when the
 * document has no usable sites at all.
 */
function normaliseFeed(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sites = {};
  const siteEntries = raw.sites && typeof raw.sites === 'object' ? raw.sites : {};
  for (const [host, entry] of Object.entries(siteEntries)) {
    const key = cleanHost(host);
    if (!key || !entry || typeof entry !== 'object' || !Array.isArray(entry.sisters)) continue;
    const sisters = [];
    for (const sister of entry.sisters) {
      if (!sister || typeof sister !== 'object') continue;
      const d = cleanHost(sister.d);
      const n = cleanText(sister.n, 60);
      if (!d || !n) continue;
      sisters.push({ d, n, p: cleanText(sister.p, 140) });
    }
    if (sisters.length) sites[key] = { sisters };
  }
  if (!Object.keys(sites).length) return null;
  const aliases = {};
  const rawAliases = raw.aliases && typeof raw.aliases === 'object' ? raw.aliases : {};
  for (const [from, to] of Object.entries(rawAliases)) {
    const a = cleanHost(from);
    const b = cleanHost(to);
    if (a && b) aliases[a] = b;
  }
  return { sites, aliases };
}

/** Fetch and parse the feed document, or throw. */
async function fetchFeed(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Write the copy atomically (a sibling temp file, then a rename). */
function saveCache() {
  try {
    const file = cacheFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, file);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[network-feed] could not save the copy: ${err.message}`);
  }
}

/**
 * Load the saved copy at start-up so a restart has something to serve while
 * the first background refresh runs. A missing or corrupt file is ignored.
 */
function loadFromDisk() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
  } catch {
    return;
  }
  const normalised = normaliseFeed(saved);
  if (normalised) cache = { ...normalised, savedAt: Number(saved.savedAt) || Date.now() };
}

/** Schedule the next background refresh; the timer never holds the process. */
function schedule(delayMs) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(refresh, delayMs);
  if (timer.unref) timer.unref();
}

/**
 * Fetch the feed and swap in the new copy on success. Never throws and
 * never rejects: a failure keeps the last good copy and is logged only.
 */
async function doRefresh() {
  try {
    const normalised = normaliseFeed(await fetchFeed(feedUrl()));
    if (!normalised) throw new Error('feed has no usable sites');
    cache = { ...normalised, savedAt: Date.now() };
    saveCache();
    schedule(TTL_MS);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[network-feed] refresh failed, keeping the last good copy: ${err.message}`);
    schedule(RETRY_MS);
  }
}

/** Run a refresh, joining any refresh already in flight. */
function refresh() {
  if (inFlight) return inFlight;
  inFlight = doRefresh().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Start-up: load the saved copy, then refresh in the background now (when
 * missing or stale) or when the copy expires. Idempotent.
 */
function start() {
  if (timer || inFlight) return;
  loadFromDisk();
  const age = cache ? Date.now() - cache.savedAt : Infinity;
  if (age >= TTL_MS) refresh();
  else schedule(Math.max(TTL_MS - age, 1000));
}

/**
 * The site's sister apps from the feed: at most MAX_SISTERS links, each
 * `https://<sister>/?utm_source=<this host>`. Returns null when no good
 * copy exists or it has no usable entry for the host, so the caller can
 * fall back to its own list - an empty strip is never returned.
 */
function sisterAppsFor(site) {
  if (!cache || !site || !site.url) return null;
  const host = hostOfUrl(site.url);
  if (!host) return null;
  const entry = cache.sites[host] || (cache.aliases[host] ? cache.sites[cache.aliases[host]] : null);
  if (!entry) return null;

  // Never link this site itself, its www twin or one of its own sibling
  // markets (the footer switcher already covers those).
  const own = new Set([host, `www.${host}`]);
  for (const alt of site.alternates || []) {
    const altHost = hostOfUrl(alt.url);
    if (altHost) own.add(altHost);
  }

  const apps = [];
  for (const sister of entry.sisters) {
    if (apps.length >= MAX_SISTERS) break;
    if (own.has(sister.d) || BLOCKED_HOSTS.has(sister.d)) continue;
    apps.push({
      href: `https://${sister.d}/?utm_source=${host}`,
      name: sister.n,
      desc: sister.p,
    });
  }
  return apps.length ? apps : null;
}

module.exports = { start, refresh, sisterAppsFor };
