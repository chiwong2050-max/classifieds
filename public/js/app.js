/* ListNear - progressive enhancement (vanilla JS, no dependencies). */
(function () {
  'use strict';

  function slugify(value) {
    return String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /* --- Image gallery ------------------------------------------------------ */
  function initGallery() {
    var main = document.getElementById('gallery-main');
    var thumbs = document.getElementById('gallery-thumbs');
    if (!main || !thumbs) return;
    thumbs.addEventListener('click', function (e) {
      var img = e.target.closest('img[data-full]');
      if (!img) return;
      main.src = img.dataset.full;
      thumbs.querySelectorAll('img').forEach(function (t) { t.removeAttribute('aria-current'); });
      img.setAttribute('aria-current', 'true');
    });
  }

  /* --- Share buttons ------------------------------------------------------ */
  function initShare() {
    document.querySelectorAll('[data-share]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var url = btn.dataset.url || window.location.href;
        var title = btn.dataset.title || document.title;
        if (navigator.share) {
          navigator.share({ title: title, url: url }).catch(function () {});
        } else if (navigator.clipboard) {
          navigator.clipboard.writeText(url).then(function () {
            var original = btn.textContent;
            btn.textContent = btn.dataset.copiedLabel || 'Link copied';
            setTimeout(function () { btn.textContent = original; }, 1800);
          });
        } else {
          window.prompt(btn.dataset.promptLabel || 'Copy this link', url);
        }
      });
    });
  }

  /* --- Post form: image count -------------------------------------------- */
  function initImageCount() {
    var input = document.querySelector('[data-images-input]');
    var out = document.querySelector('[data-images-count]');
    if (!input || !out) return;
    input.addEventListener('change', function () {
      var n = input.files ? input.files.length : 0;
      if (!n) { out.textContent = ''; return; }
      var pattern = n === 1 ? input.dataset.countOne : input.dataset.countOther;
      out.textContent = pattern ? pattern.replace('{count}', n) : '';
    });
  }

  /* --- Post form: category-specific attribute groups ---------------------- */
  function initAttrGroups() {
    var select = document.querySelector('[data-category-select]');
    var wrap = document.querySelector('[data-attr-groups]');
    if (!select || !wrap) return;

    function apply() {
      var cat = select.value;
      wrap.querySelectorAll('[data-attr-group]').forEach(function (group) {
        var key = group.dataset.attrGroup;
        var show = cat === key || (key === 'default' && cat && !['vehicles', 'jobs', 'property-rentals'].includes(cat));
        group.hidden = !show;
        // Disable hidden inputs so they are not submitted.
        group.querySelectorAll('input, select, textarea').forEach(function (el) {
          el.disabled = !show;
        });
      });
    }
    select.addEventListener('change', apply);
    apply();
  }

  /* --- Post form: country > state > city cascade -------------------------- */
  function initLocationCascade() {
    var countrySel = document.querySelector('[data-country]');
    var stateSel = document.querySelector('[data-state]');
    var citySel = document.querySelector('[data-city]');
    var cityOther = document.querySelector('[data-city-other]');
    if (!countrySel || !stateSel || !citySel) return;

    var chooseLabel = stateSel.dataset.chooseLabel || 'Choose…';
    var otherLabel = citySel.dataset.otherLabel || "City not listed";

    var desired = {
      country: countrySel.value,
      state: stateSel.dataset.value || stateSel.value,
      city: citySel.dataset.value || citySel.value,
    };

    // Show the free-text city field only when "City not listed" is chosen so
    // posters in unlisted towns are never blocked.
    function applyCityOther() {
      if (!cityOther) return;
      var isOther = citySel.value === '__other__';
      cityOther.hidden = !isOther;
      var input = cityOther.querySelector('input');
      if (input) input.required = isOther;
    }

    fetch('/api/locations', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        function fillStates() {
          var country = data[countrySel.value];
          stateSel.innerHTML = '<option value="">' + chooseLabel + '</option>';
          if (!country) return;
          Object.keys(country.regions).forEach(function (slug) {
            var opt = document.createElement('option');
            opt.value = slug;
            opt.textContent = country.regions[slug].name;
            stateSel.appendChild(opt);
          });
          if (desired.state) stateSel.value = desired.state;
        }
        function fillCities() {
          var country = data[countrySel.value];
          var state = country && country.regions[stateSel.value];
          citySel.innerHTML = '<option value="">' + chooseLabel + '</option>';
          if (state) {
            state.cities.forEach(function (name) {
              var opt = document.createElement('option');
              opt.value = slugify(name);
              opt.textContent = name;
              citySel.appendChild(opt);
            });
          }
          var otherOpt = document.createElement('option');
          otherOpt.value = '__other__';
          otherOpt.textContent = otherLabel;
          citySel.appendChild(otherOpt);
          if (desired.city) citySel.value = desired.city;
          applyCityOther();
        }

        fillStates();
        fillCities();

        countrySel.addEventListener('change', function () {
          desired.state = '';
          desired.city = '';
          fillStates();
          fillCities();
        });
        stateSel.addEventListener('change', function () {
          desired.city = '';
          fillCities();
        });
        citySel.addEventListener('change', applyCityOther);
      })
      .catch(function () { /* no-JS fallback: selects keep server-rendered options */ });
  }

  /* --- Header: filter a long country list --------------------------------- */
  function initMarketFilter() {
    var input = document.querySelector('[data-market-filter]');
    var menu = document.querySelector('[data-market-menu]');
    if (!input || !menu) return;
    input.addEventListener('input', function () {
      var q = input.value.trim().toLowerCase();
      menu.querySelectorAll('li[data-market-name]').forEach(function (li) {
        li.hidden = q !== '' && String(li.dataset.marketName || '').indexOf(q) === -1;
      });
    });
  }

  /* --- Text size (device only) -------------------------------------------- */
  var SIZE_KEY = 'listnear.adsize';
  var SIZE_VALUES = ['0.9', '1', '1.15', '1.3'];

  function readTextSize() {
    try {
      var v = localStorage.getItem(SIZE_KEY);
      return SIZE_VALUES.indexOf(v) !== -1 ? v : '1';
    } catch (e) { return '1'; }
  }

  function applyTextSize(scale) {
    document.documentElement.style.setProperty('--text-scale', scale);
  }

  function initTextSize() {
    var root = document.querySelector('[data-a11y]');
    if (!root) return;
    var toggle = root.querySelector('[data-a11y-toggle]');
    var panel = root.querySelector('[data-a11y-panel]');
    var closeBtn = root.querySelector('[data-a11y-close]');
    var sizeButtons = root.querySelectorAll('[data-size]');

    var current = readTextSize();
    applyTextSize(current);

    function markActive() {
      sizeButtons.forEach(function (b) {
        b.setAttribute('aria-pressed', b.dataset.size === current ? 'true' : 'false');
      });
    }
    markActive();

    sizeButtons.forEach(function (b) {
      b.addEventListener('click', function () {
        current = b.dataset.size;
        try { localStorage.setItem(SIZE_KEY, current); } catch (e) { /* private mode */ }
        applyTextSize(current);
        markActive();
      });
    });

    function setOpen(open) {
      if (!panel) return;
      panel.hidden = !open;
      if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (toggle) toggle.addEventListener('click', function () { setOpen(panel.hidden); });
    if (closeBtn) closeBtn.addEventListener('click', function () { setOpen(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && panel && !panel.hidden) setOpen(false);
    });
    document.addEventListener('click', function (e) {
      if (panel && !panel.hidden && !root.contains(e.target)) setOpen(false);
    });
  }

  /* --- Saved ads (device only) -------------------------------------------- */
  var SAVED_KEY = 'listnear.saved';
  var SAVED_MAX = 50;

  function readSaved() {
    try {
      var arr = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]');
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (x) { return x && x.id && x.url; }).slice(0, SAVED_MAX);
    } catch (e) { return []; }
  }

  function writeSaved(list) {
    try { localStorage.setItem(SAVED_KEY, JSON.stringify(list.slice(0, SAVED_MAX))); } catch (e) { /* ignore */ }
  }

  function isSaved(id) {
    return readSaved().some(function (x) { return x.id === id; });
  }

  function addSaved(item) {
    var list = readSaved().filter(function (x) { return x.id !== item.id; });
    list.unshift({ id: item.id, title: item.title || '', url: item.url, image: item.image || '' });
    writeSaved(list);
    return list;
  }

  function removeSaved(id) {
    var list = readSaved().filter(function (x) { return x.id !== id; });
    writeSaved(list);
    return list;
  }

  /** Share/copy one ad's own URL (never the home page). */
  function shareAd(url, title, dataset) {
    var full = url;
    try { full = new URL(url, window.location.origin).href; } catch (e) { /* keep as-is */ }
    if (navigator.share) {
      navigator.share({ title: title, url: full }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(full).catch(function () {});
    } else {
      window.prompt((dataset && dataset.prompt) || 'Copy this link', full);
    }
  }

  function updateShareListLink(saved) {
    var link = document.querySelector('[data-share-list]');
    if (!link) return;
    if (!saved.length) { link.hidden = true; return; }
    link.hidden = false;
    link.href = '/my-list/?ids=' + encodeURIComponent(saved.map(function (x) { return x.id; }).join(','));
  }

  function renderSavedList() {
    var listEl = document.querySelector('[data-saved-list]');
    if (!listEl) return;
    var dataset = listEl.dataset;
    var saved = readSaved();
    listEl.innerHTML = '';

    if (!saved.length) {
      var emptyLi = document.createElement('li');
      var empty = document.createElement('p');
      empty.className = 'a11y-empty';
      empty.textContent = dataset.empty || '';
      emptyLi.appendChild(empty);
      listEl.appendChild(emptyLi);
      updateShareListLink(saved);
      return;
    }

    saved.forEach(function (item) {
      var li = document.createElement('li');
      li.className = 'a11y-item';

      if (item.image) {
        var thumb = document.createElement('img');
        thumb.className = 'a11y-thumb';
        thumb.src = item.image;
        thumb.alt = '';
        thumb.loading = 'lazy';
        li.appendChild(thumb);
      } else {
        var ph = document.createElement('span');
        ph.className = 'a11y-thumb ph';
        ph.setAttribute('aria-hidden', 'true');
        li.appendChild(ph);
      }

      var body = document.createElement('div');
      body.className = 'a11y-item-body';

      var link = document.createElement('a');
      link.className = 'a11y-item-title';
      link.href = item.url;
      link.textContent = item.title;
      body.appendChild(link);

      var actions = document.createElement('div');
      actions.className = 'a11y-actions';

      var open = document.createElement('a');
      open.className = 'btn btn-sm btn-outline';
      open.href = item.url;
      open.textContent = dataset.open || 'Open';
      actions.appendChild(open);

      var share = document.createElement('button');
      share.type = 'button';
      share.className = 'btn btn-sm btn-brand';
      share.textContent = dataset.share || 'Share';
      share.addEventListener('click', function () { shareAd(item.url, item.title, dataset); });
      actions.appendChild(share);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-sm btn-outline';
      remove.textContent = dataset.remove || 'Remove';
      remove.addEventListener('click', function () {
        removeSaved(item.id);
        renderSavedList();
        refreshSaveButtons();
      });
      actions.appendChild(remove);

      body.appendChild(actions);
      li.appendChild(body);
      listEl.appendChild(li);
    });

    updateShareListLink(saved);
  }

  function refreshSaveButtons() {
    document.querySelectorAll('[data-save-ad]').forEach(function (btn) {
      var saved = isSaved(btn.dataset.id);
      btn.textContent = saved ? (btn.dataset.labelSaved || 'Saved') : (btn.dataset.labelSave || 'Save');
      btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    });
  }

  function initSaved() {
    document.querySelectorAll('[data-save-ad]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (isSaved(btn.dataset.id)) {
          removeSaved(btn.dataset.id);
        } else {
          addSaved({ id: btn.dataset.id, title: btn.dataset.title, url: btn.dataset.url, image: btn.dataset.image });
        }
        refreshSaveButtons();
        renderSavedList();
      });
    });

    var saveAll = document.querySelector('[data-save-all]');
    if (saveAll) {
      saveAll.addEventListener('click', function () {
        document.querySelectorAll('[data-saved-item]').forEach(function (el) {
          addSaved({ id: el.dataset.id, title: el.dataset.title, url: el.dataset.url, image: el.dataset.image });
        });
        saveAll.textContent = saveAll.dataset.savedLabel || saveAll.textContent;
        saveAll.disabled = true;
      });
    }

    document.querySelectorAll('[data-remove-saved]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.id;
        removeSaved(id);
        // Remove the parent article from the DOM
        var article = btn.closest('article');
        if (article) article.remove();
        // If no items left, show empty state
        var listEl = document.querySelector('.grid.grid-cards');
        if (listEl && !listEl.querySelector('.ad-card')) {
          listEl.innerHTML = '<div class="card card-pad center"><p class="muted mb-0">No saved ads yet. Save any ad to keep it here.</p></div>';
        }
        refreshSaveButtons();
        renderSavedList();
      });
    });

    if (document.querySelector('[data-saved-list]')) renderSavedList();
    refreshSaveButtons();
  }

  /* --- Area photos: hide the whole block if the Commons image fails ------ */
  function renderRecentViews() {
    var listEl = document.getElementById('recent-views-list');
    if (!listEl) return;
    var ids = getRecentViews();
    listEl.innerHTML = '';
    if (!ids.length) {
      listEl.innerHTML = "<p class=\"muted small\">" + t("noRecentlyViewed") + "</p>";
      return;
    }
    ids.forEach(function (id) {
      var ad = ads.getByPublicId(id);
      if (!ad) return;
      var a = document.createElement('a');
      a.className = 'btn btn-sm btn-outline grow';
      a.href = adUrl(ad);
      a.textContent = ad.title;
      listEl.appendChild(a);
      listEl.appendChild(document.createElement('br'));
    });
  }


  /* --- Recently viewed ads (device only) ----------------------------------- */
  var RV_KEY = 'listnear.recentlyViewed';
  var RV_MAX = 20;

  function recordViewedAd(id) {
    try {
      var list = JSON.parse(localStorage.getItem(RV_KEY) || '[]');
      if (!Array.isArray(list)) return;
      // Remove existing entry if present (so it moves to top)
      list = list.filter(function (x) { return x !== id; });
      // Add to top, limit length
      list.unshift(id);
      localStorage.setItem(RV_KEY, JSON.stringify(list.slice(0, RV_MAX)));
    } catch (e) { /* private mode */ }
  }

  function getRecentViews() {
    try {
      var list = JSON.parse(localStorage.getItem(RV_KEY) || '[]');
      if (!Array.isArray(list)) return [];
      return list.slice(0, RV_MAX);
    } catch (e) { return []; }
  }
  function initAreaPhotoFallback() {
    document.querySelectorAll('figure.area-photo img').forEach(function (img) {
      function hide() {
        var fig = img.closest('figure.area-photo');
        if (fig) fig.style.display = 'none';
      }
      img.addEventListener('error', hide);
      if (img.complete && img.naturalWidth === 0) hide();
    });
  }

  /* --- Service worker (app shell only) ------------------------------------ */
  function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Only reload for a *new* worker on a return visit; a first visit must not
    // reload. Saved ads and text size live in localStorage, so nothing the
    // visitor has typed or saved is affected.
    var hadController = Boolean(navigator.serviceWorker.controller);
    var refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (hadController && !refreshing) {
        refreshing = true;
        window.location.reload();
      }
    });

    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {});
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    initGallery();
    initShare();
    initImageCount();
    initAttrGroups();
    initLocationCascade();
    initMarketFilter();
    initTextSize();
    initSaved();
    renderRecentViews();
    initAreaPhotoFallback();
    initServiceWorker();
  });
})();
