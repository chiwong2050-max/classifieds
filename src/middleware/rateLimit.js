'use strict';

const rateLimit = require('express-rate-limit');
const { t } = require('../config/i18n');

/**
 * Rate limiters. Limits are intentionally generous for browsing (SEO crawlers
 * included) and tighter for state-changing endpoints (posting, reports,
 * contact relay, admin login).
 */

const jsonMessage = (message) => ({ error: message });

// Broad limiter for normal page views.
const browseLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonMessage(t('limits.browse')),
});

// Any single known crawler is held to about two requests a second so a burst
// from one bot can never slow the site down for people. The answer is a plain
// 429 with a Retry-After header. Non-bot traffic is skipped entirely, so real
// visitors (and the tests) are never affected.
const BOT_UA = /(bot\b|crawler|spider|slurp|gptbot|chatgpt|oai-searchbot|claude|anthropic|perplexity|applebot|googlebot|bingbot|yandex|duckduckbot|ccbot|bytespider|petalbot|amazonbot|semrush|ahrefs|facebookexternalhit|meta-externalagent|imagesiftbot|diffbot|ia_archiver)/i;

const crawlerLimiter = rateLimit({
  windowMs: 1000,
  max: 2,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !BOT_UA.test(String(req.get('user-agent') || '')),
  handler: (req, res) => {
    // Tell the crawler exactly how long to wait before it may try again.
    res.set('Retry-After', '1');
    res.status(429).type('text/plain').send(t('limits.crawler'));
  },
});

// Posting an ad (form submit + magic-link request).
const postLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonMessage(t('limits.post')),
});

// Contact relay + report submissions.
const actionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonMessage(t('limits.action')),
});

// Admin login (brute-force protection).
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: t('limits.adminLogin'),
});

module.exports = { browseLimiter, crawlerLimiter, postLimiter, actionLimiter, adminLoginLimiter };
