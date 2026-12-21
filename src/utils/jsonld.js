'use strict';

const config = require('../config');
const { absolute, adUrl, imageUrl } = require('./urls');
const { categoryName } = require('../config/categories');

/**
 * Build JSON-LD blocks. Output is a JSON string that is safe to embed inside a
 * <script type="application/ld+json"> tag (we escape "<" to avoid breaking out).
 */
function toSafeJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

function websiteJsonLd() {
  return toSafeJson({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: config.site.name,
    url: config.site.url,
    description: config.site.tagline,
    potentialAction: {
      '@type': 'SearchAction',
      target: `${config.site.url}/search?q={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  });
}

function breadcrumbJsonLd(items) {
  return toSafeJson({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: it.name,
      item: it.url ? absolute(it.url) : undefined,
    })),
  });
}

/** Product schema for goods/vehicles/property-lite listings. */
function productJsonLd(ad, images = []) {
  const offers = {
    '@type': 'Offer',
    priceCurrency: ad.currency || config.site.currency,
    availability: 'https://schema.org/InStock',
    url: absolute(adUrl(ad)),
  };
  if (ad.price_type === 'free') {
    offers.price = 0;
  } else if (ad.price_cents != null) {
    offers.price = (ad.price_cents / 100).toFixed(2);
  } else {
    delete offers.price;
    offers.priceSpecification = { '@type': 'PriceSpecification', priceCurrency: ad.currency || config.site.currency };
  }

  return toSafeJson({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: ad.title,
    description: ad.description.slice(0, 400),
    category: categoryName(ad.category),
    image: images.map((img) => absolute(imageUrl(img.filename))),
    offers,
    ...(ad.published_at ? { datePublished: ad.published_at.slice(0, 10) } : {}),
  });
}

/** JobPosting schema for Jobs category. */
function jobPostingJsonLd(ad) {
  const attrs = ad.attrs || {};
  const employmentType = attrs.job_type ? String(attrs.job_type).toUpperCase().replace(/[^A-Z]/g, '_') : 'OTHER';
  const block = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: ad.title,
    description: ad.description,
    datePosted: (ad.published_at || ad.created_at || '').slice(0, 10),
    employmentType,
    hiringOrganization: { '@type': 'Organization', name: config.site.name },
    jobLocation: {
      '@type': 'Place',
      address: {
        '@type': 'PostalAddress',
        addressLocality: ad.city_name,
        addressRegion: ad.state,
        addressCountry: ad.country.toUpperCase(),
      },
    },
  };
  if (ad.expires_at) block.validThrough = ad.expires_at.slice(0, 10);
  if (ad.price_cents != null && ad.price_cents > 0) {
    block.baseSalary = {
      '@type': 'MonetaryAmount',
      currency: ad.currency || config.site.currency,
      value: { '@type': 'QuantitativeValue', value: ad.price_cents / 100, unitText: 'YEAR' },
    };
  }
  return toSafeJson(block);
}

/** Pick the most appropriate schema for a given ad. */
function adJsonLd(ad, images = []) {
  if (ad.category === 'jobs') return jobPostingJsonLd(ad);
  return productJsonLd(ad, images);
}

/**
 * FAQPage schema for the FAQ page only. `items` is a list of
 * { question, answer } plain strings.
 */
function faqJsonLd(items) {
  return toSafeJson({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((it) => ({
      '@type': 'Question',
      name: it.question,
      acceptedAnswer: { '@type': 'Answer', text: it.answer },
    })),
  });
}

/**
 * Place schema for an area (town/suburb) hub page. Coordinates are included
 * only when the area file has real ones; nothing is guessed.
 */
function placeJsonLd(area, { stateName = null, countryName = null } = {}) {
  if (!area) return null;
  const block = {
    '@context': 'https://schema.org',
    '@type': 'Place',
    name: area.name,
    url: absolute(`/${area.country}/${area.state}/${area.slug}/`),
    address: {
      '@type': 'PostalAddress',
      addressLocality: area.name,
      addressRegion: stateName || String(area.state || '').toUpperCase(),
      addressCountry: String(area.country || '').toUpperCase(),
    },
  };
  if (countryName) block.address.addressCountry = countryName;
  if (Number.isFinite(area.lat) && Number.isFinite(area.lng)) {
    block.geo = { '@type': 'GeoCoordinates', latitude: area.lat, longitude: area.lng };
  }
  // sameAs: the Wikipedia article only when the summary passed the matching
  // guard (the loader drops a summary that names another country, and its URL
  // with it), so a wrong article can never be advertised here.
  if (area.wiki && area.wiki.url) block.sameAs = area.wiki.url;
  if (area.lga || area.county) block.description = area.lga || area.county;
  return toSafeJson(block);
}

/**
 * CollectionPage schema for a hub or list page (country, state, category). It
 * names what the page is, next to the BreadcrumbList that says where it sits,
 * so every public listing page carries page-type structured data. `url` is the
 * page's absolute canonical URL.
 */
function collectionPageJsonLd({ name, description = null, url }) {
  const block = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name,
    url,
  };
  if (description) block.description = description;
  return toSafeJson(block);
}

/**
 * ItemList schema for a page that lists real ads (e.g. the latest listings on
 * an area page). Built only from real rows; returns null when there are none,
 * so a page with no ads never claims a list.
 */
function itemListJsonLd(items, { name = null } = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  const block = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: it.name,
      url: it.url,
    })),
  };
  if (name) block.name = name;
  return toSafeJson(block);
}

module.exports = {
  websiteJsonLd,
  breadcrumbJsonLd,
  productJsonLd,
  jobPostingJsonLd,
  adJsonLd,
  faqJsonLd,
  placeJsonLd,
  collectionPageJsonLd,
  itemListJsonLd,
};
