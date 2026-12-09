'use strict';

const config = require('../config');
const ads = require('../db/ads');
const indexnow = require('../services/indexnow');
const { adUrl, absolute } = require('../utils/urls');
const { provideCsrf, requireCsrf } = require('../middleware/csrf');
const { t } = require('../config/i18n');

module.exports = function manageRoutes(app) {
  // --- Manage / renew an ad via its private token ---------------------------
  app.get('/manage/:token', provideCsrf, (req, res) => {
    const ad = ads.getByManageToken(req.params.token);
    if (!ad) {
      return res.status(404).render('pages/error', {
        title: t('manage.notFoundTitle'),
        status: 404,
        message: t('manage.notFoundBody'),
      });
    }

    // Only a previously approved ad (active or expired) may be renewed; the
    // view explains why for pending or rejected ads (see pages/manage.ejs).
    const canRenew = ad.status === 'active' || ad.status === 'expired';

    res.render('pages/manage', {
      title: t('manage.title'),
      metaDescription: t('manage.metaDescription'),
      canonical: `${config.site.url}/manage/${req.params.token}`,
      robots: 'noindex,nofollow',
      ad,
      token: req.params.token,
      canRenew,
      adLink: adUrl(ad),
      absoluteAdLink: absolute(adUrl(ad)),
      renewed: req.query.renewed === 'ok',
    });
  });

  // --- Renew -----------------------------------------------------------------
  app.post('/manage/:token/renew', requireCsrf, (req, res) => {
    const ad = ads.getByManageToken(req.params.token);
    if (!ad) {
      return res.status(404).render('pages/error', {
        title: t('manage.notFoundTitle'),
        status: 404,
        message: t('manage.invalidBody'),
      });
    }
    // renewAd refuses pending/rejected ads, so an owner can never publish an ad
    // that has not been approved. When it declines, the manage page re-explains
    // rather than showing a bare error.
    const renewed = ads.renewAd(req.params.token);
    if (!renewed) return res.redirect(`/manage/${req.params.token}`);
    // Renewal republishes the ad (its content change date advances), so tell
    // IndexNow - fire-and-forget, never blocking this request.
    indexnow.submit(absolute(adUrl(renewed)));
    return res.redirect(`/manage/${req.params.token}?renewed=ok`);
  });
};
