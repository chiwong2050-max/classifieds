'use strict';

/**
 * Optional, last-resort network lookup for the area builder / enricher.
 *
 * The builder reads local caches first; this module is only ever called when a
 * place has no local Wikipedia extract (builder `--allow-network`) or by the
 * enrichment job (which is network by design). Requests are rate-limited to one
 * per second and every response is cached on disk, so a re-run never
 * re-fetches.
 *
 * Nothing here invents data: on any failure it returns null and the caller
 * leaves the field empty.
 */

const fs = require('fs');
const path = require('path');

// A polite, identifiable User-Agent with a working contact address, as the
// Wikimedia API etiquette requires.
const USER_AGENT = 'ListNear-area-builder/1.0 (+https://listnear.app; support@listnear.app)';

let lastCallAt = 0;

async function politeFetchJson(url, { minIntervalMs = 1000, timeoutMs = 15000, userAgent = USER_AGENT } = {}) {
  const wait = lastCallAt + minIntervalMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastCallAt = Date.now();
  const res = await fetch(url, {
    headers: { 'user-agent': userAgent, accept: 'application/json' },
    // A batch job must never hang on one slow host.
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  return res.json();
}

// Read-through disk cache: a key maps to a parsed JSON file.
function cached(cacheDir, group, key) {
  if (!cacheDir) return { __miss: true, file: null };
  const safe = encodeURIComponent(key).replace(/%2F/gi, '_').replace(/\//g, '_');
  const file = path.join(cacheDir, group, `${safe}.json`);
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* fall through and re-fetch */
    }
  }
  return { __miss: true, file };
}

function store(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}

/**
 * Wikipedia summary for a title, cached under `<cacheDir>/wiki/`.
 * @returns {Promise<{extract:string, title:string, url:string, thumbnail?:object, originalimage?:object}|null>}
 */
async function wikiSummary(title, { cacheDir, minIntervalMs, userAgent } = {}) {
  if (!title) return null;
  const key = encodeURIComponent(title).replace(/%20/g, '_').replace(/\//g, '_');
  const hit = cached(cacheDir, 'wiki', key);
  if (!hit.__miss) return hit;
  if (!cacheDir) return null;

  const data = await politeFetchJson(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
    { minIntervalMs, userAgent }
  );
  const extract = data && typeof data.extract === 'string' ? data.extract.trim() : '';
  if (!extract) return null;

  const desktop = data.content_urls && data.content_urls.desktop;
  const out = {
    extract,
    title: data.title || title,
    url: (desktop && desktop.page) || null,
    thumbnail: data.thumbnail || null,
    originalimage: data.originalimage || null,
  };
  return store(hit.file, out);
}

/**
 * Nearest Wikipedia articles to a coordinate (Wikimedia geosearch).
 * @returns {Promise<Array<{title:string, dist:number}>>}
 */
async function wikiGeosearch(lat, lon, { radiusKm = 5, limit = 5, cacheDir, minIntervalMs, userAgent } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const key = `${lat},${lon},${radiusKm},${limit}`;
  const hit = cached(cacheDir, 'geosearch', key);
  if (!hit.__miss) return hit;
  if (!cacheDir) return [];

  const params = new URLSearchParams({
    action: 'query',
    list: 'geosearch',
    gscoord: `${lat}|${lon}`,
    gsradius: String(Math.round(radiusKm * 1000)),
    gslimit: String(limit),
    format: 'json',
    origin: '*',
  });
  const data = await politeFetchJson(`https://en.wikipedia.org/w/api.php?${params}`, { minIntervalMs, userAgent });
  const rows = (data && data.query && data.query.geosearch) || [];
  const out = rows.map((r) => ({ title: r.title, dist: r.dist }));
  return store(hit.file, out);
}

/**
 * Commons image metadata (author + licence) for a file name. Commons only.
 * @returns {Promise<{author:string|null, licence:string|null, commonsUrl:string}|null>}
 */
async function commonsImageInfo(fileName, { cacheDir, minIntervalMs, userAgent } = {}) {
  if (!fileName) return null;
  const key = fileName;
  const hit = cached(cacheDir, 'commons', key);
  if (!hit.__miss && hit.thumbUrl) return hit;
  if (!cacheDir) return null;

  const cleanName = String(fileName).split('#')[0].split('?')[0].replace(/^\d+px-/, '');
  const params = new URLSearchParams({
    action: 'query',
    titles: `File:${cleanName}`,
    prop: 'imageinfo',
    iiprop: 'extmetadata|url|mime|size',
    iiurlwidth: '800',
    format: 'json',
    origin: '*',
  });
  const data = await politeFetchJson(`https://commons.wikimedia.org/w/api.php?${params}`, { minIntervalMs, userAgent });
  const pages = (data && data.query && data.query.pages) || {};
  const page = Object.values(pages)[0];
  const ii = page && page.imageinfo && page.imageinfo[0];
  const meta = ii && ii.extmetadata;
  if (!ii) return null;
  const mime = String(ii.mime || '');
  if (!mime.startsWith('image/') || /svg|tiff|pdf/i.test(mime)) return null;
  const stripUrl = (u) => {
    try {
      const x = new URL(u);
      x.search = '';
      x.hash = '';
      return x.toString();
    } catch {
      return String(u || '').split('?')[0];
    }
  };
  const thumbUrl = stripUrl(ii.thumburl || ii.url || '');
  if (!/upload\.wikimedia\.org|thumb\.wikimedia\.org/.test(thumbUrl)) return null;
  const strip = (html) => String(html || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  const out = {
    file: ((page.title || '').replace(/^File:/i, '') || cleanName).replace(/ /g, '_'),
    author: strip(meta && meta.Artist && meta.Artist.value) || null,
    licence: strip(meta && meta.LicenseShortName && meta.LicenseShortName.value) || null,
    commonsUrl: stripUrl(ii.descriptionurl || '') || `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(cleanName).replace(/%20/g, '_')}`,
    thumbUrl,
    mime,
  };
  return store(hit.file, out);
}

module.exports = { wikiSummary, wikiGeosearch, commonsImageInfo, USER_AGENT };
