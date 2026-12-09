'use strict';

/**
 * IndexNow notifier.
 *
 * When an indexable page is created or its content changes we tell the search
 * engines about the URL so they re-crawl it quickly. Everything here is
 * fire-and-forget:
 *   - `submit()` returns immediately and never throws, so it can never block or
 *     fail a user request;
 *   - URLs are batched (up to 100 per call) and sent at most once a minute;
 *   - every failure is swallowed and logged only.
 *
 * The key comes from the `INDEXNOW_KEY` environment variable. The matching key
 * file (`https://<host>/<key>.txt`) is served by the host, not created here, so
 * there is no secret in the repository. When the key is unset the module is a
 * no-op.
 *
 * Callers must only submit genuinely indexable URLs - never a noindex or thin
 * page - because IndexNow has no way to retract a URL.
 */

const config = require('../config');

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const BATCH_SIZE = 100;
const MIN_INTERVAL_MS = 60 * 1000;

const queue = [];
const pending = new Set();
let timer = null;
let lastSentAt = 0;

/** Host of a URL, or null when it is not a usable absolute URL. */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function schedule() {
  if (timer || !queue.length) return;
  // One call per minute: the first batch goes out at once, later ones wait.
  const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastSentAt));
  timer = setTimeout(flush, wait);
  if (timer.unref) timer.unref();
}

async function flush() {
  timer = null;
  if (!queue.length) return;

  const key = config.indexnow.key;
  if (!key) {
    queue.length = 0;
    pending.clear();
    return;
  }

  const batch = queue.splice(0, BATCH_SIZE);
  lastSentAt = Date.now();
  try {
    const host = hostOf(batch[0]);
    if (!host) throw new Error('no usable host');
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host,
        key,
        keyLocation: `https://${host}/${key}.txt`,
        urlList: batch,
      }),
    });
    if (!res.ok) console.warn(`[indexnow] ${res.status} for ${batch.length} url(s)`);
  } catch (err) {
    // Never surface: IndexNow failures must not affect the app at all.
    console.warn(`[indexnow] failed: ${err.message}`);
  } finally {
    // Allow a URL that changes again later to be re-submitted.
    for (const url of batch) pending.delete(url);
    if (queue.length) schedule();
  }
}

/**
 * Queue one URL or a list of URLs. Returns synchronously; the network call
 * happens later on a timer. Duplicates already queued are ignored.
 * @param {string|string[]} urls
 */
function submit(urls) {
  const key = config.indexnow.key;
  if (!key) return; // Not configured: stay a no-op (and never hit the network).

  const list = Array.isArray(urls) ? urls : [urls];
  for (const raw of list) {
    const url = String(raw == null ? '' : raw).trim();
    if (!url || pending.has(url)) continue;
    pending.add(url);
    queue.push(url);
  }
  schedule();
}

module.exports = {
  submit,
  // Exposed for tests.
  _pending: () => queue.length,
  _reset: () => {
    queue.length = 0;
    pending.clear();
    if (timer) clearTimeout(timer);
    timer = null;
    lastSentAt = 0;
  },
};
