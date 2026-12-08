/* =============================================================================
   velo-appicon.js  -  change the Velo app icon from INSIDE the app.

   Hold the Velo logo or name (top of the chat list, the side menu, About) for half a second, or open
   Settings > App Icon: a pop-up shows the 4 icons. Tapping one
     * changes the icon on the phone (the native bridge switches the launcher icon), and
     * changes the Velo logo everywhere inside the app (header, menu, About, welcome screen ...).
   It can be changed again at any time; the current icon has a tick.

   Needs  web/app-icons/icon-1.png ... icon-4.png  (one per icon) next to index.html.
   ========================================================================== */
(function () {
  'use strict';
  if (window.__veloAppIcon) return;
  window.__veloAppIcon = true;

  var KEY = 'velo:appIcon';
  var COUNT = 4;
  var LOGO_SEL = 'img[src$="icon.png"], img[src$="mainimg.png"]';
  var HOLD_SEL = '#screen-main .hero-title > div:first-child, .drawer-brand, .about-logo, .logo-mark';
  var NAMES = {
    'icon.png':    ['Classic', 'Ring', 'Briefcase', 'V Logo'],            // Velo Business
    'mainimg.png': ['Classic', 'Swoosh', 'Slash V', 'Orbit']              // Velo
  };
  var APP_LOGO = (function () {
    var i = document.querySelector(LOGO_SEL);
    return i && /mainimg\.png/.test(i.getAttribute('src') || '') ? 'mainimg.png' : 'icon.png';
  })();
  var LABELS = NAMES[APP_LOGO];

  function native() { return window.VeloAndroid && typeof window.VeloAndroid.setAppIcon === 'function' ? window.VeloAndroid : null; }
  function stored() {
    try { var v = parseInt(localStorage.getItem(KEY), 10); return v >= 1 && v <= COUNT ? v : null; } catch (e) { return null; }
  }
  function tileSrc(n) { return 'app-icons/icon-' + n + '.png'; }

  /** which icon is on right now: the phone knows best (it can also be changed from the launcher) */
  function current() {
    var n = native();
    if (n) { try { var v = n.getAppIcon(); if (v >= 1 && v <= COUNT) return v; } catch (e) { /* ignore */ } }
    return stored() || 1;
  }

  // ---------------------------------------------------------------- the logo inside the app
  var applied = 0;
  function swap(img, n) {
    if (!img.dataset.viOrig) img.dataset.viOrig = img.getAttribute('src') || '';
    img.dataset.vi = String(n);
    img.setAttribute('src', tileSrc(n));
  }
  function applyAll(n) {
    applied = n;
    document.documentElement.setAttribute('data-app-icon', String(n));
    var list = document.querySelectorAll(LOGO_SEL + ', img[data-vi]');
    for (var i = 0; i < list.length; i++) swap(list[i], n);
  }
  // logos that the app draws later (Velo Business cards ...)
  function watch() {
    try {
      new MutationObserver(function (recs) {
        if (!applied) return;
        for (var i = 0; i < recs.length; i++) {
          var add = recs[i].addedNodes;
          for (var j = 0; j < add.length; j++) {
            var el = add[j];
            if (el.nodeType !== 1) continue;
            if (el.tagName === 'IMG') { if (el.matches(LOGO_SEL)) swap(el, applied); }
            else if (el.firstElementChild) { var ls = el.querySelectorAll(LOGO_SEL); for (var k = 0; k < ls.length; k++) swap(ls[k], applied); }
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
  }

  /** make the logos match the phone (only once an icon was ever chosen, so the first start looks as before) */
  function sync() {
    var cur = current();
    var had = stored() !== null;
    if (cur !== 1 || had) {
      try { localStorage.setItem(KEY, String(cur)); } catch (e) { /* ignore */ }
      if (cur !== applied) applyAll(cur);
    }
    refreshPicker();
  }

  // ---------------------------------------------------------------- the picker
  var wrap = null, status = null;
  function build() {
    if (wrap) return wrap;
    var host = document.querySelector('.modal-wrap');
    host = host ? host.parentNode : document.body;
    wrap = document.createElement('div');
    wrap.className = 'modal-wrap';
    wrap.id = 'veloIconModal';
    var tiles = '';
    for (var i = 1; i <= COUNT; i++) {
      tiles += '<button type="button" class="vi-tile" data-n="' + i + '" aria-label="' + LABELS[i - 1] + '">' +
        '<span class="vi-img"><img src="' + tileSrc(i) + '" alt="" draggable="false"><span class="vi-tick"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span></span>' +
        '<span class="vi-name">' + LABELS[i - 1] + '</span></button>';
    }
    wrap.innerHTML = '<div class="modal-card vi-card"><button type="button" class="vi-x" data-x aria-label="Close"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button><h3>App icon</h3>' +
      '<p class="vi-sub">Pick the Velo icon you like. It changes on your phone and inside the app, and you can change it again any time.</p>' +
      '<div class="vi-grid">' + tiles + '</div>' +
      '<div class="vi-status" id="viStatus"></div>' +
      '<p class="vi-hint">Tip: hold the Velo logo or name at the top to open this.</p></div>';
    host.appendChild(wrap);
    status = wrap.querySelector('#viStatus');
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap || (e.target.closest && e.target.closest('.vi-x'))) { close(); return; }     // dark background or the X
      var t = e.target.closest ? e.target.closest('.vi-tile') : null;
      if (t) choose(parseInt(t.getAttribute('data-n'), 10));
    });
    return wrap;
  }
  function refreshPicker() {
    if (!wrap) return;
    var cur = current();
    var tiles = wrap.querySelectorAll('.vi-tile');
    for (var i = 0; i < tiles.length; i++) tiles[i].classList.toggle('on', parseInt(tiles[i].getAttribute('data-n'), 10) === cur);
  }
  function open() {
    build(); sync();
    status.textContent = ''; status.className = 'vi-status';
    wrap.classList.add('show');
    if (window.veloPopupsRescan) window.veloPopupsRescan();
  }
  function close() { if (wrap) wrap.classList.remove('show'); }

  function choose(n) {
    if (!(n >= 1 && n <= COUNT)) return;
    var nat = native(), ok = true;
    if (nat) { try { ok = nat.setAppIcon(n) !== false; } catch (e) { ok = false; } }
    if (!ok) { status.textContent = 'The phone would not change the icon. Try again.'; status.className = 'vi-status bad'; return; }
    try { localStorage.setItem(KEY, String(n)); } catch (e) { /* ignore */ }
    applyAll(n);
    refreshPicker();
    status.className = 'vi-status good';
    status.textContent = nat ? 'Done — your home screen may take a few seconds to show the new icon.' : 'Done — the icon inside the app changed. (The phone icon changes in the Velo app.)';
    setTimeout(close, 1500);
  }

  // ---------------------------------------------------------------- hold the logo / name
  var timer = null, pressT = null, sx = 0, sy = 0, held = false, holdEl = null, suppressUntil = 0;
  function cancel() {
    clearTimeout(timer); clearTimeout(pressT); timer = pressT = null;
    if (holdEl) { holdEl.classList.remove('vi-press'); holdEl = null; }
  }
  document.addEventListener('pointerdown', function (e) {
    var t = e.target && e.target.closest ? e.target.closest(HOLD_SEL) : null;
    if (!t || (e.pointerType === 'mouse' && e.button !== 0)) return;
    cancel(); sx = e.clientX; sy = e.clientY; held = false; holdEl = t;
    pressT = setTimeout(function () { if (holdEl) holdEl.classList.add('vi-press'); }, 160);
    timer = setTimeout(function () {
      held = true; suppressUntil = Date.now() + 700;
      try { if (navigator.vibrate) navigator.vibrate(14); } catch (er) { /* ignore */ }
      cancel(); open();
    }, 520);
  }, true);
  document.addEventListener('pointermove', function (e) { if (timer && (Math.abs(e.clientX - sx) > 12 || Math.abs(e.clientY - sy) > 12)) cancel(); }, true);
  ['pointerup', 'pointercancel', 'dragstart', 'scroll'].forEach(function (ev) { document.addEventListener(ev, cancel, true); });
  // the tap that ends a long press must not also open a chat, the menu ...
  document.addEventListener('click', function (e) {
    if (Date.now() < suppressUntil && e.target.closest && e.target.closest(HOLD_SEL)) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  // Settings > App Icon
  document.addEventListener('click', function (e) {
    var r = e.target.closest ? e.target.closest('#openAppIconRow') : null;
    if (r) open();
  });

  function start() {
    watch();
    sync();
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') sync(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.veloAppIcon = { open: open, close: close, set: choose, current: current };
})();
