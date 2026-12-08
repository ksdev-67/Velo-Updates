/* =============================================================================
   velo-updater.js  -  Settings > App Updates, and the "I started fine" signal for the self-update.

   The phone downloads newer versions of the app's screens by itself (every 12 hours on Wi-Fi, see VeloOta.java) and starts
   using them the next time the app opens. This file
     * tells the phone the new screens started properly (otherwise it goes back to the previous version after 3 tries),
     * shows the real version in About,
     * adds the "App Updates" screen: a timeline of the published versions (oldest to newest), what is in each one (README.md, changed files),
       and a Refresh button. A downloaded update only starts after the app was NOT used for 2 minutes.
   ========================================================================== */
(function () {
  'use strict';
  if (window.__veloUpdater) return;
  window.__veloUpdater = true;

  function nat() { return window.VeloAndroid && typeof window.VeloAndroid.updateStatus === 'function' ? window.VeloAndroid : null; }
  function status() { var n = nat(); if (!n) return null; try { return JSON.parse(n.updateStatus()); } catch (e) { return null; } }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ago(ms) {
    if (!ms) return 'not yet';
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }

  // ---- 1. the page started properly -> the phone trusts this version (3 seconds after the app is really running)
  var tries = 0;
  (function ping() {
    if (!nat()) return;
    if (window.__veloBooted) { setTimeout(function () { try { window.VeloAndroid.otaBooted(); } catch (e) { /* older app */ } }, 3000); return; }
    if (++tries < 240) setTimeout(ping, 500);
  })();

  // ---- 2. the version in About
  function showVersion() {
    var n = window.VeloAndroid;
    if (!n || typeof n.getWebVersion !== 'function') return;
    var v = ''; try { v = n.getWebVersion(); } catch (e) { return; }
    var els = document.querySelectorAll('.about-ver');
    for (var i = 0; i < els.length; i++) if (v) els[i].textContent = 'Version ' + v;
    var sub = document.getElementById('vuRowSub');
    if (sub && v) sub.textContent = 'Version ' + v + ' - the app keeps itself up to date';
  }

  // ---- 3. tiny Markdown: # headings, - lists, **bold**, `code`
  function mini(md) {
    var out = [], inList = false;
    String(md).replace(/\r/g, '').split('\n').filter(function (ln) { return !/^\s*(\*\*)?changed files\b/i.test(ln); }).forEach(function (ln) {
      var t = esc(ln).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
      var h = /^(#{1,3})\s+(.*)$/.exec(t), li = /^\s*[-*]\s+(.*)$/.exec(t);
      if (li) { if (!inList) { out.push('<ul>'); inList = true; } out.push('<li>' + li[1] + '</li>'); return; }
      if (inList) { out.push('</ul>'); inList = false; }
      if (h) out.push('<h4>' + h[2] + '</h4>'); else if (t.trim()) out.push('<p>' + t + '</p>');
    });
    if (inList) out.push('</ul>');
    return out.join('');
  }

  // ---- 4. versions: read from the update site (and kept on the phone so the screen also works with no internet)
  var SITE = 'https://ksveloupdates.pages.dev';
  var NAMES = { velomsg: 'Velo Messenger', velobs: 'Velo Business' };
  function lsGet(k) { try { return JSON.parse(localStorage.getItem('velo:upd:' + k)); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem('velo:upd:' + k, JSON.stringify(v)); } catch (e) { /* storage full: not important */ } }
  function pv(v) { var m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v || ''); return m ? [+m[1], +m[2], +m[3]] : null; }
  function cmp(a, b) { var x = pv(a), y = pv(b); if (!x || !y) return 0; for (var i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; }
  function kb(n) { n = Number(n) || 0; return n > 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB'; }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function get(url, asJson) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 12000);
    return fetch(url + (url.indexOf('?') < 0 ? '?t=' + Date.now() : ''), { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { clearTimeout(timer); if (!r.ok) throw new Error('http ' + r.status); return asJson ? r.json() : r.text(); },
            function (e) { clearTimeout(timer); throw e; });
  }

  // ---- 5. the App Updates screen
  var wrap = null, poll = null, seq = 0;
  var S = { app: 'velobs', list: [], sel: '', picked: false, st: null, say: { text: '', cls: '', right: '' }, offline: false };
  var CHECK_SVG = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#04210f" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  function $(id) { return document.getElementById(id); }
  function build() {
    if (wrap) return wrap;
    var host = document.querySelector('.modal-wrap');
    host = host ? host.parentNode : document.body;
    wrap = document.createElement('div');
    wrap.className = 'modal-wrap vu-full';
    wrap.id = 'veloUpdModal';
    wrap.innerHTML = '<div class="modal-card vu-card"><button type="button" class="vu-x" data-close aria-label="Close"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
      '<div class="vu-title" role="heading" aria-level="1">Velo Updates</div><div class="vu-sub">Your app version and its updates</div>' +
      '<div class="vu-status" id="vuStatus"></div><div id="vuApp"></div>' +
      '<div class="vu-note" id="vuNote"></div>' +
      '<button type="button" class="vu-re" id="vuCheck">Refresh</button>' +
      '<p class="vu-foot">Velo asks the update site for the next version (for example 4.0.1) every 12 hours on Wi-Fi, downloads it quietly, and starts using it after you have not used the app for 2 minutes.</p></div>';
    host.appendChild(wrap);
    wrap.addEventListener('click', function (e) {
      var t = e.target;
      if (t === wrap || (t.closest && t.closest('.vu-x'))) { close(); return; }
      var pt = t.closest ? t.closest('.vu-pt') : null;
      if (pt) { select(pt.getAttribute('data-v')); return; }
      if (t.closest && t.closest('#vuCheck')) refresh();
    });
    return wrap;
  }
  function say(text, cls, right) {
    S.say = { text: text, cls: cls || '', right: right || '' };
    var el = $('vuStatus'); if (!el) return;
    var icon = cls === 'done' ? '<span class="ic ok">' + CHECK_SVG + '</span>' : cls === 'bad' ? '<span class="ic no">!</span>' : '<span class="ic spin"></span>';
    el.className = 'vu-status' + (cls ? ' ' + cls : '');
    el.innerHTML = icon + '<span class="tx">' + esc(text) + '</span>' + (right ? '<small>' + esc(right) + '</small>' : '');
  }
  function note() {
    var s = S.st, el = $('vuNote'); if (!el) return;
    var out = [];
    if (s && s.checking) out.push('Checking for updates...');
    else if (s) {
      if (s.ready) out.push('<b>Version ' + esc(s.ready) + '</b> is downloaded. It starts after Velo has not been used for 2 minutes.');
      if (s.result && !(s.ready && /downloaded/i.test(s.result))) out.push(esc(s.result));
      if (s.last) out.push('Last checked: ' + ago(s.last));
    }
    el.innerHTML = out.join('<br>');
  }
  function listFor(s) {
    var list = ((((lsGet('versions') || {}).apps || {})[S.app] || {}).versions || []).slice();
    return list;
  }
  function mergeInstalled(list) {         // the version that runs on this phone is always on the line, even when the site cannot be reached
    var s = S.st, seen = {};
    list.forEach(function (x) { seen[x.version] = 1; });
    if (s && s.version && pv(s.version) && !seen[s.version]) list.push({ version: s.version, local: true });
    list.sort(function (a, b) { return cmp(a.version, b.version); });
    return list;
  }
  function paintApp() {
    var el = $('vuApp'); if (!el) return;
    var list = S.list, s = S.st;
    if (!list.length) { el.innerHTML = ''; return; }
    var latest = list[list.length - 1].version;
    var latestLive = null; list.forEach(function (x) { if (!x.local) latestLive = x.version; });
    var pts = list.map(function (x, i) {
      var v = x.version, last = i === list.length - 1;
      var cls = 'vu-pt' + (v === S.sel ? ' sel' : '') + (last ? ' latest' : '') + (s && v === s.version ? ' me' : '');
      return '<button type="button" class="' + cls + '" data-v="' + esc(v) + '">' + (last ? '<span class="vu-tip">Latest ' + esc(v) + '</span><span class="vu-tail"></span>' : '') +
        '<span class="vu-dot">' + (s && v === s.version ? '<i></i>' : '') + '</span><span class="l">' + esc(v) + '</span></button>';
    }).join('');
    el.innerHTML = '<div class="vu-app"><h2>' + esc(NAMES[S.app] || 'Velo') + (latestLive ? '<span class="vu-badge">latest ' + esc(latestLive) + '</span>' : '') + '</h2>' +
      '<div class="vu-meta">' + list.length + ' version' + (list.length === 1 ? '' : 's') + ', oldest to newest</div>' +
      '<div class="vu-tl" id="vuTl">' + pts + '</div><div class="vu-det" id="vuDet"></div></div>';
    var tl = $('vuTl'), cur = tl && tl.querySelector('.vu-pt.sel');
    if (tl && cur) tl.scrollLeft = Math.max(0, cur.offsetLeft - tl.clientWidth / 2 + cur.offsetWidth / 2);
    paintDetail();
  }
  function paintDetail() {
    var det = $('vuDet'); if (!det) return;
    var v = S.sel, x = null, s = S.st;
    S.list.forEach(function (i) { if (i.version === v) x = i; });
    if (!x) { det.innerHTML = ''; return; }
    var pills = '';
    if (!x.local) pills += '<span class="vu-pill live">Live &#10003;</span>';
    if (s && v === s.version) pills += '<span class="vu-pill me">Installed</span>';
    else if (s && v === s.ready) pills += '<span class="vu-pill wait">Downloaded</span>';
    var rows = '<div class="vu-row"><span>Version <b>' + esc(v) + '</b></span>' + pills + '</div>';
    if (!x.local && x.fileCount != null) {
      rows += '<div class="vu-row"><span>Files <b>' + x.fileCount + '</b></span><span>Changed <b>' + x.changedCount + '</b></span><span>Size <b>' + kb(x.totalBytes) + '</b></span></div>';
      if (x.built) rows += '<div class="vu-row"><span>Built <b>' + esc(new Date(x.built).toLocaleString()) + '</b></span></div>';
    }
    det.innerHTML = rows + '<div class="vu-md" id="vuMd"><p class="vu-dim">Loading notes...</p></div><div class="vu-files" id="vuFiles"></div>';
    var mine = ++seq, app = S.app;
    function cached(kind) { return lsGet(kind + ':' + app + ':' + v); }
    function paintMd(t) { if (mine !== seq || !$('vuMd')) return; $('vuMd').innerHTML = t ? mini(t) : '<p class="vu-dim">No README.md in this version.</p>'; }
    function paintFiles(m) {
      if (mine !== seq || !$('vuFiles')) return;
      var ch = m && m.changed && m.changed.length ? m.changed : null;
      $('vuFiles').innerHTML = ch ? '<span>Changed files (' + ch.length + '):</span>' + ch.slice(0, 40).map(function (f) { return '<code>' + esc(String(f).split('/').pop()) + '</code>'; }).join('') + (ch.length > 40 ? '<span class="vu-dim">+' + (ch.length - 40) + ' more</span>' : '') : '';
    }
    if (x.local) {
      var st2 = S.st;
      if (st2 && st2.active && v === st2.version) fetch('_update/README.md', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(paintMd, function () { paintMd(''); });
      else paintMd('');
      return;
    }
    paintMd(cached('readme')); paintFiles(cached('manifest'));
    get(SITE + '/' + app + '/' + v + '/README.md').then(function (t) { if (/^\s*<!doctype html|^\s*<html/i.test(t)) throw 0; lsSet('readme:' + app + ':' + v, t); paintMd(t); }, function () { if (cached('readme') == null) paintMd(''); });
    get(SITE + '/' + app + '/' + v + '/manifest.json', true).then(function (m) { lsSet('manifest:' + app + ':' + v, { changed: m.changed || [] }); paintFiles(m); }, function () { /* keeps what is saved */ });
  }
  function select(v) {
    if (!v || v === S.sel) return;
    S.sel = v; S.picked = true;
    var pts = document.querySelectorAll('#vuTl .vu-pt');
    for (var i = 0; i < pts.length; i++) pts[i].classList.toggle('sel', pts[i].getAttribute('data-v') === v);
    paintDetail();
  }
  // "Connecting To Server..." -> "Pulling Repositories..." -> "Done"
  function load() {
    S.st = status();
    S.app = (S.st && S.st.app) || S.app;
    S.list = mergeInstalled(listFor(S.st));
    if (!S.sel || !S.list.some(function (x) { return x.version === S.sel; })) S.sel = S.list.length ? S.list[S.list.length - 1].version : '';
    paintApp(); note();
    say('Connecting to Server...');
    var t0 = Date.now(), loadId = (load.id = (load.id || 0) + 1);
    return get(SITE + '/versions.json', true).then(function (data) {
      if (loadId !== load.id) return;
      return wait(Math.max(0, 600 - (Date.now() - t0))).then(function () {
        if (loadId !== load.id) return;
        say('Pulling Repositories...');
        lsSet('versions', data);
        S.offline = false;
        S.list = mergeInstalled((((data.apps || {})[S.app] || {}).versions || []).slice());
        var t1 = Date.now();
        return wait(700).then(function () {
          if (loadId !== load.id) return;
          var keep = S.sel;
          if (!S.picked || !S.list.some(function (x) { return x.version === keep; })) S.sel = S.list.length ? S.list[S.list.length - 1].version : '';
          var n = S.list.filter(function (x) { return !x.local; }).length;
          say('Done', 'done', n + ' version' + (n === 1 ? '' : 's'));
          S.sel = S.sel || '';
          paintApp(); note();
        });
      });
    }, function () {
      if (loadId !== load.id) return;
      S.offline = true;
      var saved = listFor(S.st).length;
      return wait(500).then(function () {
        if (loadId !== load.id) return;
        say(saved ? 'No connection' : 'Could not connect to the server', 'bad', saved ? 'showing saved info' : '');
        paintApp(); note();
      });
    });
  }
  function refresh() {
    var n = nat();
    var btn = $('vuCheck');
    if (btn) btn.disabled = true;
    if (!n) { load().then(function () { if (btn) btn.disabled = false; }); return; }
    try { n.updateCheckNow(); } catch (e) { load().then(function () { if (btn) btn.disabled = false; }); return; }
    S.st = status(); note(); say('Checking for updates...');
    clearInterval(poll);
    var t0 = Date.now();
    poll = setInterval(function () {
      S.st = status(); note();
      if (!S.st || (!S.st.checking && Date.now() - t0 > 1200) || Date.now() - t0 > 180000) {
        clearInterval(poll);
        load().then(function () { if (btn) btn.disabled = false; });
      }
    }, 1000);
  }
  function open() {
    build();
    if (S.st === null) S.st = status();
    S.picked = false;
    wrap.classList.add('show');
    load();
  }
  function close() { clearInterval(poll); load.id = (load.id || 0) + 1; if (wrap) wrap.classList.remove('show'); var b = $('vuCheck'); if (b) b.disabled = false; }

  document.addEventListener('click', function (e) {
    var row = e.target.closest ? e.target.closest('#openUpdatesRow') : null;
    if (row) { e.preventDefault(); open(); }
  });
  document.addEventListener('DOMContentLoaded', showVersion);
  setTimeout(showVersion, 1500);
  window.veloUpdates = { open: open, close: close, status: status };
})();
