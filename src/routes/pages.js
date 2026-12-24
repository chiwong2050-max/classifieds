'use strict';

const config = require('../config');
const ads = require('../db/ads');
const { LOCATIONS, locations } = require('../config/locations');
const { CATEGORIES } = require('../config/categories');
const { websiteJsonLd, faqJsonLd, breadcrumbJsonLd, itemListJsonLd } = require('../utils/jsonld');
const { adUrl, imageUrl, absolute } = require('../utils/urls');
const siteStats = require('../utils/siteStats');
const { buildGlance } = require('../utils/glance');
const { t } = require('../config/i18n');

// The per-country FAQ items the brief asks for (Is it free? How are ads
// checked? Can I post without an account?) plus the original set. Defined once
// and reused by the home page and the FAQ page so the visible text and the
// FAQPage schema always match. Answers live in the locale files.
const HOME_FAQ_KEYS = ['free', 'checked', 'account'];
const FAQ_KEYS = ['post', 'free', 'review', 'checked', 'account', 'report', 'favourites', 'safe', 'support'];

module.exports = function pageRoutes(app) {
  // --- Home -----------------------------------------------------------------
  app.get('/', (req, res) => {
    const country = config.site.country;
    const counts = ads.categoryCounts({ country });
    const { rows: recent } = ads.searchAds({ country }, { limit: 8 });

    const current = locations()[country];
    const states = current
      ? Object.entries(current.regions).map(([slug, s]) => ({ slug, name: s.name }))
      : [];

    // "At a glance": real counts only (see utils/glance.js), cached per market.
    const stats = siteStats.locationStats({ country });
    const glance = buildGlance({
      place: config.site.countryName,
      listings: stats.listings,
      towns: stats.towns,
      categories: stats.categories,
      postHref: '/post/',
    });

    // A short, per-country FAQ on the home page. The visible questions and the
    // FAQPage schema are built from the SAME list, so the two always match.
    const faqItems = HOME_FAQ_KEYS.map((key) => ({
      question: t(`faq.q.${key}`),
      answer: t(`faq.a.${key}`, { siteName: config.site.name }),
    }));
    const jsonLd = [websiteJsonLd()];
    const faq = faqJsonLd(faqItems);
    if (faq) jsonLd.push(faq);

    res.render('pages/home', {
      title: t('home.metaTitle', { siteName: config.site.name }),
      metaDescription: t('home.metaDescription', { tagline: config.site.tagline, countryName: config.site.countryName }),
      canonical: `${config.site.url}/`,
      jsonLd,
      faqItems,
      counts,
      recent,
      states,
      country,
      glance,
    });
  });

  // --- Location data for the post form (progressive enhancement) -----------
  app.get('/api/locations', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.json(LOCATIONS);
  });

  // --- Browse (full index) --------------------------------------------------
  app.get('/browse/', (req, res) => {
    const country = config.site.country;
    const counts = ads.categoryCounts({});
    const current = locations()[country];
    // The same links the page renders: the main categories, then the states of
    // this market. Region slugs come straight from the catalogue.
    const links = CATEGORIES.map((c) => ({ name: c.name, url: absolute(`/${country}/${c.slug}/`) }));
    if (current) {
      for (const [slug, region] of Object.entries(current.regions)) {
        links.push({ name: region.name, url: absolute(`/${country}/${slug}/`) });
      }
    }
    const jsonLd = [
      breadcrumbJsonLd([
        { name: t('breadcrumb.home'), url: '/' },
        { name: t('nav.browse'), url: '/browse/' },
      ]),
      itemListJsonLd(links, { name: t('browse.heading') }),
    ];
    res.render('pages/browse', {
      title: t('browse.metaTitle'),
      metaDescription: t('browse.metaDescription', { siteName: config.site.name }),
      canonical: `${config.site.url}/browse/`,
      jsonLd,
      counts,
    });
  });

  // --- FAQ ------------------------------------------------------------------
  // Answers live in the locale files so each market reads in its own words.
  // FAQPage JSON-LD is emitted on this page (and a short set on the home page).
  app.get('/faq/', (req, res) => {
    const items = FAQ_KEYS.map((key) => ({
      question: t(`faq.q.${key}`),
      answer: t(`faq.a.${key}`, { siteName: config.site.name }),
    }));
    res.render('pages/faq', {
      title: t('faq.title'),
      metaDescription: t('faq.metaDescription', { siteName: config.site.name }),
      canonical: `${config.site.url}/faq/`,
      items,
      jsonLd: faqJsonLd(items),
    });
  });

  // --- Shared "my list" (device-only favourites) ----------------------------
  // A visitor's saved ads live on their own device. This page lets them open a
  // shared list (ad ids in the query) and copy it into their device list. It is
  // never indexed and needs no account.
  app.get('/my-list/', (req, res) => {
    const ids = String(req.query.ids || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    const items = [];
    for (const id of ids) {
      const ad = ads.getByPublicId(id);
      if (!ad) continue;
      const image = ads.getPrimaryImage(ad.id);
      items.push({
        id: ad.public_id,
        title: ad.title,
        url: adUrl(ad),
        shareUrl: absolute(adUrl(ad)),
        image: image ? imageUrl(image.filename) : null,
      });
    }
    res.render('pages/my-list', {
      title: t('savedList.shareTitle'),
      metaDescription: t('savedList.shareMeta', { siteName: config.site.name }),
      canonical: `${config.site.url}/my-list/`,
      robots: 'noindex,follow',
      items,
    });
  });

  // --- llms.txt -------------------------------------------------------------
  // A short, plain-text summary for AI crawlers (public and always allowed).
  // The host appends the "other apps by the same publisher" list, so this file
  // only covers this market: a name, a one-line summary, a short paragraph and
  // real key-page links.
  app.get('/llms.txt', (req, res) => {
    const url = config.site.url;
    const lines = [
      `# ${config.site.name}`,
      '',
      `> ${t('llms.intro', { siteName: config.site.name })}`,
      '',
      t('llms.body', { siteName: config.site.name }),
      '',
      '## Key pages',
      '',
      `- [Home](${url}/)`,
      `- [Browse all categories and locations](${url}/browse/)`,
      `- [Frequently asked questions](${url}/faq/)`,
      `- [Post a free ad](${url}/post/)`,
      `- [Safety tips](${url}/safety/)`,
      '',
      `${t('legal.contact.title')}: ${config.site.contactEmail}`,
      '',
    ];
    res.type('text/plain').send(lines.join('\n'));
  });

  // --- Static / legal pages -------------------------------------------------
  // Every info page shows a visible "Home > page" breadcrumb, and the same
  // trail is emitted as BreadcrumbList JSON-LD so the two always match.
  const staticPages = {
    '/privacy/': { view: 'pages/privacy', title: () => t('legal.privacy.title'), desc: () => t('legal.privacy.metaDescription', { siteName: config.site.name }) },
    '/terms/': { view: 'pages/terms', title: () => t('legal.terms.title'), desc: () => t('legal.terms.metaDescription', { siteName: config.site.name }) },
    '/safety/': { view: 'pages/safety', title: () => t('legal.safety.title'), desc: () => t('legal.safety.metaDescription', { siteName: config.site.name }) },
    '/about/': { view: 'pages/about', crumb: () => t('footer.about'), title: () => t('legal.about.title', { siteName: config.site.name }), desc: () => t('legal.about.metaDescription', { siteName: config.site.name }) },
    '/contact/': { view: 'pages/contact', title: () => t('legal.contact.title'), desc: () => t('legal.contact.metaDescription', { siteName: config.site.name }) },
    '/listing-policy/': { view: 'pages/listing_policy', title: () => t('legal.listingPolicy.title'), desc: () => t('legal.listingPolicy.metaDescription', { siteName: config.site.name }) },
  };

  for (const [path, meta] of Object.entries(staticPages)) {
    app.get(path, (req, res) => {
      res.render(meta.view, {
        title: meta.title(),
        metaDescription: meta.desc(),
        canonical: `${config.site.url}${path}`,
        jsonLd: breadcrumbJsonLd([
          { name: t('breadcrumb.home'), url: '/' },
          { name: meta.crumb ? meta.crumb() : meta.title(), url: path },
        ]),
      });
    });
  }
};
