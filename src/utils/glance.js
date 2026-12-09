'use strict';

/**
 * "At a glance" block for hub pages (home + category/area hubs).
 *
 * It shows a few short, specific facts that are really in the database (counts
 * passed in by the caller) plus three related-question links into real pages.
 * Nothing is invented: the caller only ever passes counts it has measured, and
 * a count of zero is simply omitted rather than written as "0 ...".
 */

const config = require('../config');
const { t, tp } = require('../config/i18n');

/**
 * Build the glance block.
 * @param {object} opts
 * @param {string} opts.place       Human place name for the facts ("Sacramento").
 * @param {number} opts.listings    Active listings in this place (0 hides it).
 * @param {number} [opts.towns]     Towns/cities with listings (hubs only).
 * @param {number} [opts.categories] Categories with listings here (towns only).
 * @param {number} [opts.inCategory] Listings in this exact category (0 hides it).
 * @param {string} [opts.category]  Category label, when on a category page.
 * @param {string} opts.postHref    Prefilled "post an ad" link.
 * @returns {{facts:string[], questions:Array<{q:string,href:string}>}|null}
 */
function buildGlance({
  place,
  listings = 0,
  towns = 0,
  categories = 0,
  inCategory = 0,
  category = null,
  postHref = '/post/',
} = {}) {
  const facts = [];
  if (listings > 0) facts.push(tp('glance.listings', listings, { place }));
  if (inCategory > 0 && category) facts.push(tp('glance.inCategory', inCategory, { category }));
  if (towns > 0) facts.push(tp('glance.towns', towns));
  if (categories > 0) facts.push(tp('glance.categories', categories));

  const questions = [
    { q: t('glance.qPost', { place }), href: postHref },
    { q: t('glance.qReview', { siteName: config.site.name }), href: '/faq/' },
    { q: t('glance.qSafe'), href: '/safety/' },
  ];

  if (!facts.length) return null;
  return { facts, questions };
}

module.exports = { buildGlance };
