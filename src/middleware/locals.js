'use strict';

const config = require('../config');
const { t, tp } = require('../config/i18n');
const { CATEGORIES } = require('../config/categories');
const { locations, LOCATIONS, slugify } = require('../config/locations');
const { appsForMarket } = require('../config/apps');
const networkFeed = require('../services/networkFeed');
const helpers = require('../utils/helpers');
const urls = require('../utils/urls');
const { alternatePathFor } = require('../utils/seo');

/**
 * Footer "Our other free apps": the cross-app funnel feed's sister apps for
 * this host (fetched server-side, see services/networkFeed.js), falling back
 * to the static catalogue - capped at five, like the feed - while no good
 * feed copy exists, so the strip never empties or breaks a page.
 */
function otherAppsFor(site) {
  const sisters = networkFeed.sisterAppsFor(site);
  if (sisters) return sisters;
  return appsForMarket(site.key)
    .slice(0, 5)
    .map((app) => ({
      href: app.href,
      name: t(`apps.${app.key}.name`),
      desc: t(`apps.${app.key}.desc`),
    }));
}

/**
 * Injects values every template needs (site config, categories, helper
 * functions, current path) so views stay free of boilerplate.
 */
function localsMiddleware(req, res, next) {
  res.locals.site = config.site;
  // i18n helpers: all UI text is resolved from locale files via these.
  res.locals.t = t;
  res.locals.tp = tp;
  res.locals.locale = config.site.locale;
  res.locals.categories = CATEGORIES;
  res.locals.locations = LOCATIONS;
  // Footer "Our other free apps" (feed sisters for this host, static fallback).
  res.locals.otherApps = otherAppsFor(config.site);
  res.locals.slugify = slugify;
  res.locals.helpers = helpers;
  res.locals.urls = urls;
  res.locals.imageUrl = urls.imageUrl;
  res.locals.imageThumbUrl = urls.imageThumbUrl;
  res.locals.currentPath = req.path;
  res.locals.query = req.query || {};
  // Path used for hreflang alternates and the country picker. Generic pages
  // (/, /about/, /browse/, /post/) exist on every market, so the same path is
  // the true equivalent; location pages fall back to that market's home page
  // (see utils/seo.js).
  res.locals.alternatePath = alternatePathFor(req);
  res.locals.isAdmin = Boolean(req.session && req.session.isAdmin);
  res.locals.maxImages = config.uploads.maxImages;
  res.locals.expiryDays = config.ad.expiryDays;
  res.locals.turnstileSiteKey = config.turnstile.siteKey;
  res.locals.turnstileEnabled = config.turnstile.enabled;
  res.locals.year = new Date().getFullYear();

  // Defaults that individual routes can override before render().
  res.locals.title = config.site.name;
  res.locals.metaDescription = config.site.tagline;
  res.locals.canonical = urls.absolute(req.path);
  res.locals.robots = 'index,follow';
  // Sharing image. The brand card is the site-wide default; an area page may
  // override it with its own verified Wikimedia photo (see routes/listings.js).
  res.locals.ogImage = urls.absolute('/img/og-listnear.png');
  // Alt text for the share image; routes that swap in a different image
  // (an ad photo or an area's Wikimedia photo) override this too.
  res.locals.ogImageAlt = t('common.ogImageAlt', { siteName: config.site.name });
  res.locals.jsonLd = null;
  res.locals.bodyClass = '';
  res.locals.flash = null;
  next();
}

module.exports = { localsMiddleware };
