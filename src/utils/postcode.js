'use strict';

/**
 * Postcode / ZIP format guard.
 *
 * A postcode is only ever shown for a town when it matches that country's own
 * format. The bug this fixes: a US ZIP matched to an Australian town by name
 * ("Springfield 07081" on the Victoria hub). Australian postcodes are 4
 * digits, so a 5-digit US ZIP can never be accepted for an AU area.
 *
 * Formats are the public national patterns (nothing invented). A country with
 * no pattern here cannot be checked for format, so it is allowed through - the
 * caller still enforces that the postcode record's own country equals the
 * area's country (see scripts/import-areas.js and scripts/enrich-areas.js).
 */

// Alphanumeric where the national system is alphanumeric; digits elsewhere.
const PATTERNS = {
  au: /^\d{4}$/,
  us: /^\d{5}(?:-\d{4})?$/,
  gb: /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i,
  ca: /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d$/i,
  nz: /^\d{4}$/,
  ie: /^[AC-FHKNPRTV-Y]\d{2}\s?[AC-FHKNPRTV-Y0-9]{4}$/i,
  de: /^\d{5}$/,
  fr: /^\d{5}$/,
  es: /^\d{5}$/,
  it: /^\d{5}$/,
  pt: /^\d{4}-\d{3}$/,
  nl: /^\d{4}\s?[A-Z]{2}$/i,
  ch: /^\d{4}$/,
  at: /^\d{4}$/,
  be: /^\d{4}$/,
  dk: /^\d{4}$/,
  no: /^\d{4}$/,
  se: /^\d{3}\s?\d{2}$/,
  fi: /^\d{5}$/,
  pl: /^\d{2}-\d{3}$/,
  br: /^\d{5}-?\d{3}$/,
  mx: /^\d{5}$/,
  in: /^\d{6}$/,
  jp: /^\d{3}-?\d{4}$/,
  za: /^\d{4}$/,
  sg: /^\d{6}$/,
  my: /^\d{5}$/,
  cn: /^\d{6}$/,
  kr: /^\d{5}$/,
  ph: /^\d{4}$/,
  id: /^\d{5}$/,
  th: /^\d{5}$/,
  ar: /^\d{4}$/,
  ru: /^\d{6}$/,
  tr: /^\d{5}$/,
};

/**
 * True when `code` is a plausible postcode for `country`. A country with no
 * known format is not rejected here (returns true) - format is only one half
 * of the rule.
 */
function isValidPostcode(country, code) {
  const value = String(code == null ? '' : code).trim();
  if (!value) return false;
  const pattern = PATTERNS[String(country || '').toLowerCase()];
  if (!pattern) return true;
  return pattern.test(value);
}

module.exports = { PATTERNS, isValidPostcode };
