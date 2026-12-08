/* =============================================================================
   VELO NATIVE BRIDGE  (shared by Velo Messenger + Velo Business Android apps)

   Loaded as a plain <script> BEFORE app.js, and ONLY inside the Android app
   (shared/prepare-web.mjs injects it into the copied index.html).  On a normal
   website it does nothing, so the web version keeps working exactly as before.

   What it adds inside the Android WebView:
     1. Google sign-in   - the native Google account pop-up (Credential Manager),
                           because Google blocks OAuth pop-ups inside WebViews.
                           app.js calls window.VeloNative.googleSignIn(...)
     2. Push             - a OneSignal *web-SDK-shaped* shim on top of the native
                           OneSignal Cordova plugin, so app.js' existing
                           OneSignalDeferred code works unchanged.
     3. Notification API - window.Notification (missing in WebView) backed by
                           local notifications.
     4. Share / Save     - navigator.share(), and <a download> for blob:/data:
                           files (photo save, chat backup) via the Android
                           share sheet.
     5. Back button, system-bar colours, camera/mic/notification prompt after login,
                           on-screen error banner, repaint nudges.
   ========================================================================== */
(function () {
  'use strict';

  var Cap = window.Capacitor;
  if (!Cap || typeof Cap.isNativePlatform !== 'function' || !Cap.isNativePlatform()) return;   // plain website: do nothing
  if (window.VeloNative) return;

  var VELO = (window.VeloNative = { native: true, platform: 'android', version: '1.0.0' });

  var noop = function () {};
  function log() { try { console.log.apply(console, ['[VeloNative]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ } }
  function warn() { try { console.warn.apply(console, ['[VeloNative]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ } }
  function plugin(name) {
    try { if (Cap.Plugins && Cap.Plugins[name]) return Cap.Plugins[name]; } catch (e) { /* ignore */ }
    try { if (typeof Cap.registerPlugin === 'function') return Cap.registerPlugin(name); } catch (e) { /* ignore */ }
    return null;
  }
  function makeError(code, message) { var e = new Error(message); e.code = code; return e; }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* A page that stops painting (seen on some phones after a system dialog) is nudged back to life. */
  function forceRepaint() {
    try {
      var b = document.body; if (!b) return;
      b.style.opacity = '0.999';
      void b.offsetHeight;
      requestAnimationFrame(function () { b.style.opacity = ''; });
      window.dispatchEvent(new Event('resize'));
    } catch (e) { /* ignore */ }
  }
  VELO.forceRepaint = forceRepaint;

  /* Small red banner for uncaught JavaScript errors, so a problem on a phone can be screenshotted and fixed.
     Turn off with  window.VELO_SHOW_ERRORS = false  (set before app.js loads). */
  (function errorBanner() {
    if (window.VELO_SHOW_ERRORS === false) return;
    var shown = 0, box = null;
    function show(msg) {
      if (shown >= 4) return;
      shown++;
      try {
        if (!box) {
          box = document.createElement('div');
          box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;background:#7f1d1d;color:#fff;' +
            'font:12px/1.4 monospace;padding:8px 10px;border-radius:10px;max-height:34vh;overflow:auto;white-space:pre-wrap;' +
            'word-break:break-word;box-shadow:0 6px 24px rgba(0,0,0,.5)';
          box.addEventListener('click', function () { if (box) { box.remove(); box = null; } });
        }
        box.textContent = 'Velo error (tap to close)\n' + msg;
        (document.body || document.documentElement).appendChild(box);
        setTimeout(function () { if (box) { box.remove(); box = null; } }, 15000);
      } catch (e) { /* ignore */ }
    }
    window.addEventListener('error', function (e) {
      var m = e && e.message;
      if (!m || /^Script error\.?$/i.test(m) || /ResizeObserver/i.test(m)) return;
      show(m + (e.filename ? '\n' + String(e.filename).split('/').pop() + ':' + e.lineno + ':' + e.colno : ''));
    });
    window.addEventListener('unhandledrejection', function (e) {
      var r = e && e.reason, m = String((r && (r.message || r.code)) || r || '');
      if (!m || /network|fetch|Failed to load|timeout|offline|cancel|abort|popup-closed/i.test(m)) return;
      show('Promise: ' + m);
    });
  })();

  /* ---------------------------------------------------------------------------
     0) WARM START  (this phone has been signed in before)
        -> app.js skips the splash / "Loading your chats"; velo-native.css paints a plain screen
           in the app colour instead.  Cleared on log-out (app.js), set after the first load.
     ------------------------------------------------------------------------- */
  (function warmStart() {
    try {
      if (localStorage.getItem('velo:warm') !== '1') return;
      window.VELO_WARM = true;
      var root = document.documentElement;
      root.classList.add('velo-warm');
      var th = localStorage.getItem('velo:theme') || 'system';
      var light = th === 'light' || (th === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      if (light) root.classList.add('velo-light');
    } catch (e) { /* ignore */ }
  })();

  /* ---------------------------------------------------------------------------
     1) GOOGLE SIGN-IN  (native pop-up)
        Returns { idToken, accessToken }.  app.js turns that into a Firebase
        credential with signInWithCredential / reauthenticateWithCredential.
        scopes -> e.g. ['https://www.googleapis.com/auth/drive.file'] gives a
        Google access token for the Drive backup feature.
     ------------------------------------------------------------------------- */
  function mapGoogleError(err) {
    var msg = String((err && (err.message || err.errorMessage)) || err || '');
    if (/cancel|dismiss|closed by|user.?closed|12501|reauth/i.test(msg)) return makeError('auth/popup-closed-by-user', msg);
    if (/network|timeout|unreachable|UNAVAILABLE/i.test(msg)) return makeError('auth/network-request-failed', msg);
    if (/no credential|NoCredential|28444|developer.?console|10:|DEVELOPER_ERROR|default_web_client_id|not been registered|Cannot find/i.test(msg)) {
      return makeError('auth/google-not-configured',
        'Google sign-in is not set up for this app build yet. Add this build\'s SHA-1 to the Firebase Android app, put the new google-services.json in the repo secret, then rebuild. ' +
        '(Also make sure a Google account is added on this phone.)  Details: ' + msg.slice(0, 140));
    }
    var e = makeError((err && err.code && String(err.code).indexOf('auth/') === 0) ? err.code : 'auth/internal-error', msg || 'Google sign-in failed. Please try again.');
    return e;
  }

  VELO.googleSignIn = function (opts) {
    opts = opts || {};
    var FA = plugin('FirebaseAuthentication');
    if (!FA || typeof FA.signInWithGoogle !== 'function') {
      return Promise.reject(makeError('auth/internal-error', 'The native Google sign-in plugin is missing from this build.'));
    }
    var req = { skipNativeAuth: true };
    if (opts.scopes && opts.scopes.length) req.scopes = opts.scopes.slice();
    // 1st choice: the classic Google account chooser (pick the account -> done).  The newer Credential Manager
    // "Sign in with Google" sheet adds a second "You're signing back in to ..." confirmation page, so it is only the fallback.
    var legacyReq = {}; for (var k in req) legacyReq[k] = req[k]; legacyReq.useCredentialManager = false;
    return FA.signInWithGoogle(legacyReq).catch(function (err) {
      var code = mapGoogleError(err).code;
      if (code === 'auth/popup-closed-by-user' || code === 'auth/network-request-failed') throw err;
      return FA.signInWithGoogle(req);
    }).then(function (res) {
      var c = (res && res.credential) || {};
      if (!c.idToken) throw makeError('auth/internal-error', 'Google did not return an ID token. Check that Google sign-in is enabled in Firebase Authentication and that google-services.json is the one for this app.');
      return { idToken: c.idToken, accessToken: c.accessToken || null };
    }, function (err) { throw mapGoogleError(err); });
  };
  VELO.googleSignOut = function () {
    var FA = plugin('FirebaseAuthentication');
    try { if (FA && FA.signOut) return Promise.resolve(FA.signOut()).catch(noop); } catch (e) { /* ignore */ }
    return Promise.resolve();
  };

  /* ---------------------------------------------------------------------------
     2) ONESIGNAL  (native push, exposed through the web-SDK API app.js expects)
     ------------------------------------------------------------------------- */
  function nativeOneSignal() {
    var p = window.plugins && window.plugins.OneSignal;
    if (p && p.Notifications && p.User) return p;
    var o = window.OneSignal;
    if (o && o.default && o.default.Notifications) return o.default;
    if (o && o.Notifications && o.User) return o;
    return null;
  }

  function buildOneSignalShim(os) {
    var st = { perm: false, opted: false, ready: false };
    var listeners = { click: [], foregroundWillDisplay: [], permissionChange: [], change: [] };
    var wired = {};
    function fan(list, ev) { list.slice().forEach(function (fn) { try { fn(ev); } catch (e) { warn('listener error', e); } }); }
    function refresh() {
      var jobs = [];
      try { jobs.push(os.Notifications.getPermissionAsync().then(function (v) { st.perm = !!v; }, noop)); } catch (e) { /* ignore */ }
      try { jobs.push(os.User.pushSubscription.getOptedInAsync().then(function (v) { st.opted = !!v; }, noop)); } catch (e) { /* ignore */ }
      return Promise.all(jobs);
    }
    function wireNative() {
      // ONE native listener per event; app listeners are fanned out from it
      os.Notifications.addEventListener('click', function (ev) { fan(listeners.click, ev); });
      os.Notifications.addEventListener('foregroundWillDisplay', function (ev) { fan(listeners.foregroundWillDisplay, ev); });   // sync, so preventDefault() works
      os.Notifications.addEventListener('permissionChange', function (granted) {
        st.perm = !!granted; fan(listeners.permissionChange, granted); VELO.refreshNotificationPermission();
      });
      os.User.pushSubscription.addEventListener('change', function (ev) {
        try { st.opted = !!(ev && ev.current && ev.current.optedIn); } catch (e) { /* ignore */ }
        fan(listeners.change, ev);
      });
    }
    var shim = {
      native: true,
      init: function (cfg) {
        cfg = cfg || {};
        if (!cfg.appId) return Promise.reject(new Error('OneSignal appId missing'));
        try { os.initialize(cfg.appId); } catch (e) { return Promise.reject(e); }
        wireNative();
        return sleep(150).then(refresh).then(function () { st.ready = true; });
      },
      login: function (externalId) { try { os.login(String(externalId)); } catch (e) { warn('login', e); } return Promise.resolve(); },
      logout: function () { try { os.logout(); } catch (e) { warn('logout', e); } return Promise.resolve(); },
      Notifications: {
        get permission() { return st.perm; },
        requestPermission: function () {
          return Promise.resolve(os.Notifications.requestPermission(true)).then(function (ok) {
            st.perm = !!ok; VELO.refreshNotificationPermission(); return !!ok;
          }, function () { return st.perm; });
        },
        addEventListener: function (name, fn) { if (listeners[name]) listeners[name].push(fn); },
        removeEventListener: function (name, fn) { var l = listeners[name]; if (l) { var i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
      },
      User: {
        PushSubscription: {
          get optedIn() { return st.opted; },
          optIn: function () {
            st.opted = true;
            try { os.User.pushSubscription.optIn(); } catch (e) { warn('optIn', e); }
            return sleep(700).then(refresh).then(function () { fan(listeners.change, {}); });
          },
          optOut: function () {
            st.opted = false;
            try { os.User.pushSubscription.optOut(); } catch (e) { warn('optOut', e); }
            return sleep(400).then(refresh);
          },
          addEventListener: function (name, fn) { if (name === 'change') listeners.change.push(fn); },
          removeEventListener: function (name, fn) { var i = listeners.change.indexOf(fn); if (i >= 0) listeners.change.splice(i, 1); },
        },
      },
    };
    return shim;
  }

  // app.js does: window.OneSignalDeferred.push(function (OneSignal) { ... })
  // Run those callbacks with the shim, once the native Cordova plugin has loaded.
  (function setupOneSignalDeferred() {
    var queue = [];
    var shim = null;
    var giveUpAt = Date.now() + 20000;
    var timer = null;
    function flush() {
      if (!shim) return;
      var q = queue.splice(0, queue.length);
      q.forEach(function (fn) { try { var r = fn(shim); if (r && r.catch) r.catch(function (e) { warn('OneSignalDeferred callback', e); }); } catch (e) { warn('OneSignalDeferred callback', e); } });
    }
    function poll() {
      var os = nativeOneSignal();
      if (os) { shim = buildOneSignalShim(os); VELO.oneSignal = shim; clearInterval(timer); flush(); return; }
      if (Date.now() > giveUpAt) { clearInterval(timer); warn('Native OneSignal plugin not found - push is off.'); }
    }
    window.OneSignalDeferred = {
      push: function (fn) { if (typeof fn !== 'function') return; queue.push(fn); flush(); },
      length: 0,
    };
    timer = setInterval(poll, 150);
    document.addEventListener('deviceready', poll, false);
    poll();
  })();

  /* ---------------------------------------------------------------------------
     3) window.Notification  (WebView has none) -> local notifications
     ------------------------------------------------------------------------- */
  var LN = plugin('LocalNotifications');
  var notifPerm = 'default';
  function applyPerm(display) {
    notifPerm = display === 'granted' ? 'granted' : (display === 'denied' ? 'denied' : 'default');
  }
  VELO.refreshNotificationPermission = function () {
    if (!LN || !LN.checkPermissions) return Promise.resolve(notifPerm);
    return Promise.resolve(LN.checkPermissions()).then(function (r) { applyPerm(r && r.display); return notifPerm; }, function () { return notifPerm; });
  };
  VELO.requestNotificationPermission = function () {
    if (!LN || !LN.requestPermissions) return Promise.resolve(notifPerm);
    return Promise.resolve(LN.requestPermissions()).then(function (r) { applyPerm(r && r.display); return notifPerm; }, function () { return notifPerm; });
  };

  var liveNotifs = {};
  var notifSeq = 0;
  function notifId(tag) {
    if (tag) { var h = 7; for (var i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) | 0; return (Math.abs(h) % 2000000000) + 1; }
    notifSeq = (notifSeq + 1) % 100000;
    return ((Date.now() % 1900000000) + notifSeq) + 1;
  }
  function VeloNotification(title, opts) {
    opts = opts || {};
    var self = this;
    this.title = String(title == null ? '' : title);
    this.body = String(opts.body == null ? '' : opts.body);
    this.tag = opts.tag ? String(opts.tag) : '';
    this.onclick = null;
    this._id = notifId(this.tag);
    liveNotifs[this._id] = this;
    if (LN && LN.schedule) {
      Promise.resolve(LN.schedule({ notifications: [{ id: this._id, title: this.title, body: this.body, smallIcon: 'ic_stat_velo', largeIcon: 'ic_notification_large', autoCancel: true, extra: { tag: this.tag } }] })).catch(function (e) { warn('local notification', e); });
    }
    this.close = function () { try { if (LN && LN.cancel) LN.cancel({ notifications: [{ id: self._id }] }); } catch (e) { /* ignore */ } delete liveNotifs[self._id]; };
  }
  Object.defineProperty(VeloNotification, 'permission', { get: function () { return notifPerm; } });
  VeloNotification.requestPermission = function (cb) {
    return VELO.requestNotificationPermission().then(function (p) { if (typeof cb === 'function') { try { cb(p); } catch (e) { /* ignore */ } } return p; });
  };
  VeloNotification.maxActions = 0;
  try { Object.defineProperty(window, 'Notification', { value: VeloNotification, configurable: true, writable: true }); } catch (e) { window.Notification = VeloNotification; }
  if (LN && LN.addListener) {
    try {
      LN.addListener('localNotificationActionPerformed', function (ev) {
        var n = ev && ev.notification && liveNotifs[ev.notification.id];
        if (n && typeof n.onclick === 'function') { try { n.onclick({ target: n }); } catch (e) { warn('notification click', e); } }
      });
    } catch (e) { /* ignore */ }
  }
  VELO.refreshNotificationPermission();

  /* ---------------------------------------------------------------------------
     4) SHARE + SAVE-TO-DEVICE
     ------------------------------------------------------------------------- */
  var FS = plugin('Filesystem');
  var SH = plugin('Share');

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(fr.error || new Error('read failed')); };
      fr.onload = function () { var s = String(fr.result || ''); resolve(s.slice(s.indexOf(',') + 1)); };
      fr.readAsDataURL(blob);
    });
  }
  function safeFileName(n) {
    n = String(n || 'velo-file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
    return n.slice(0, 120) || 'velo-file';
  }
  function writeCacheFile(blob, name) {
    if (!FS) return Promise.reject(new Error('Filesystem plugin missing'));
    return blobToBase64(blob).then(function (b64) {
      return FS.writeFile({ path: 'velo-share/' + Date.now() + '-' + safeFileName(name), data: b64, directory: 'CACHE', recursive: true });
    }).then(function (r) { return r.uri; });
  }
  function shareNative(opts) {
    if (!SH) return Promise.reject(new Error('Share plugin missing'));
    return Promise.resolve(SH.share(opts)).catch(function (e) {
      var m = String((e && e.message) || e || '');
      if (/cancel/i.test(m)) { var ab = new Error('Share canceled'); ab.name = 'AbortError'; throw ab; }
      throw e;
    });
  }

  try {
    navigator.canShare = function (data) { return !!(data && (data.files || data.text || data.url || data.title)); };
    navigator.share = function (data) {
      data = data || {};
      var files = data.files ? Array.prototype.slice.call(data.files) : [];
      var prep = files.length
        ? Promise.all(files.map(function (f) { return writeCacheFile(f, f.name); }))
        : Promise.resolve([]);
      return prep.then(function (uris) {
        var o = { dialogTitle: data.title || 'Share' };
        if (data.title) o.title = data.title;
        if (data.text) o.text = data.text;
        if (data.url) o.url = data.url;
        if (uris.length) o.files = uris;
        return shareNative(o);
      });
    };
  } catch (e) { warn('navigator.share patch failed', e); }

  // <a download href="blob:..."> -> save into the cache, then let the person pick where it goes (Files, Drive, Photos...)
  var origAnchorClick = HTMLAnchorElement.prototype.click;
  function saveBlobUrl(href, name) {
    return fetch(href).then(function (r) { return r.blob(); }).then(function (blob) {
      return writeCacheFile(blob, name).then(function (uri) { return shareNative({ title: name, dialogTitle: 'Save "' + name + '"', files: [uri] }); });
    }).catch(function (e) { if (!e || e.name !== 'AbortError') warn('download failed', e); });
  }
  HTMLAnchorElement.prototype.click = function () {
    var a = this;
    try {
      if (a.hasAttribute('download') && /^(blob:|data:)/i.test(a.href)) { saveBlobUrl(a.href, a.getAttribute('download') || 'velo-file'); return; }
    } catch (e) { /* fall through */ }
    return origAnchorClick.apply(a, arguments);
  };
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
    if (a && /^(blob:|data:)/i.test(a.href)) { ev.preventDefault(); saveBlobUrl(a.href, a.getAttribute('download') || 'velo-file'); }
  }, true);

  /* ---------------------------------------------------------------------------
     5) SYSTEM BARS, BACK BUTTON, FIRST-LAUNCH PERMISSIONS
     ------------------------------------------------------------------------- */
  // The area behind the status / navigation bar is always the dark window colour (#050914), whatever the app theme is,
  // so the bar icons are always light.  (Following the light theme made them dark-on-dark and unreadable.)
  (function syncSystemBars() {
    var SB = plugin('SystemBars');
    if (!SB || !SB.setStyle) return;
    function apply() { try { SB.setStyle({ style: 'DARK' }); } catch (e) { /* ignore */ } }
    apply();
    document.addEventListener('DOMContentLoaded', apply);
    window.addEventListener('load', apply);
  })();

  // Android back button: close the top-most thing, else go back a screen, else minimise (never kill the app)
  (function setupBackButton() {
    var AppP = plugin('App');
    if (!AppP || !AppP.addListener) return;
    function clickFirst(root, selectors) {
      for (var i = 0; i < selectors.length; i++) {
        var el = root.querySelector(selectors[i]);
        if (el && !el.disabled) { el.click(); return true; }
      }
      return false;
    }
    function closeModal(wrap) {
      if (wrap.id === 'googleWaitModal') return true;   // sign-in in progress - ignore back
      var btns = wrap.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        if (/^(cancel|close|not now|no|later|back|done|dismiss)\b/i.test((btns[i].textContent || '').trim()) && !btns[i].disabled) { btns[i].click(); return true; }
      }
      if (clickFirst(wrap, ['[data-close]', '.modal-close', '.close', '[id$="Close"]', '[id$="Cancel"]'])) return true;
      wrap.classList.remove('show');
      return true;
    }
    function handleBack() {
      var d = document;
      var modals = d.querySelectorAll('.modal-wrap.show');
      if (modals.length) return closeModal(modals[modals.length - 1]);
      var iv = d.getElementById('imgViewer');
      if (iv && !iv.classList.contains('hidden')) return clickFirst(d, ['#ivClose']);
      var sv = d.getElementById('storyViewer');
      if (sv && !sv.classList.contains('hidden')) { if (clickFirst(sv, ['[id$="Close"]', '[id*="close" i]', 'button'])) return true; }
      var so = d.getElementById('sheetOverlay');
      if (so && so.classList.contains('show')) { so.click(); return true; }
      var dr = d.getElementById('drawerOverlay');
      if (dr && dr.classList.contains('show')) { dr.click(); return true; }
      var screens = d.querySelectorAll('.screen.active');
      var scr = screens.length ? screens[screens.length - 1] : null;
      if (scr) {
        if (clickFirst(scr, ['button.back', '#loginBack', '.back', '[id$="Back"]'])) return true;
      }
      return false;
    }
    AppP.addListener('backButton', function () {
      var handled = false;
      try { handled = handleBack(); } catch (e) { warn('back handler', e); }
      if (!handled) { try { AppP.minimizeApp(); } catch (e) { /* ignore */ } }
    });
    // came back from Settings / a permission dialog -> refresh what we show about permissions
    try { AppP.addListener('resume', function () { VELO.refreshNotificationPermission(); forceRepaint(); setTimeout(forceRepaint, 400); }); } catch (e) { /* ignore */ }
  })();

  // Camera + microphone (calls, video, voice notes) and notifications are asked ONCE, right after the person
  // gets past the welcome / login screens, so nobody is surprised in the middle of a call.  Android shows its own dialogs.
  // Turn off with  window.VELO_ASK_PERMISSIONS_ON_START = false  (set before app.js loads).
  VELO.requestAllPermissions = function () {
    var chain = Promise.resolve();
    chain = chain.then(function () {
      var md = navigator.mediaDevices;
      if (!md || !md.getUserMedia) return;
      return md.getUserMedia({ audio: true, video: true })
        .catch(function (e) { if (e && /NotFound|Overconstrained|NotReadable/i.test(e.name || '')) return md.getUserMedia({ audio: true }); throw e; })   // phone without a camera
        .then(function (stream) { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); }, noop);
    });
    chain = chain.then(function () { return sleep(400); }).then(function () {
      var os = VELO.oneSignal;
      if (os && os.Notifications && !os.Notifications.permission) return os.Notifications.requestPermission().catch(noop);
      return VELO.requestNotificationPermission();
    });
    return chain.then(function () { return VELO.refreshNotificationPermission(); });
  };
  var PERMS_FLAG = 'velo:nativePermsAsked:v1';
  function insideApp() { return !!document.querySelector('.screen.active:not(.auth-screen)'); }
  function maybeAskPermissions() {
    if (window.VELO_ASK_PERMISSIONS_ON_START === false || lsGet(PERMS_FLAG)) return;
    var t = setInterval(function () {
      if (!insideApp()) return;
      clearInterval(t);
      lsSet(PERMS_FLAG, String(Date.now()));
      setTimeout(function () { VELO.requestAllPermissions().then(function () { forceRepaint(); setTimeout(forceRepaint, 400); }, noop); }, 1500);
    }, 1000);
  }
  if (document.readyState === 'complete') maybeAskPermissions();
  else window.addEventListener('load', maybeAskPermissions);

  // The page is a fixed phone frame.  When a text field gets focus the browser scrolls the nearest
  // scrollable box to reveal it - including the frame itself, which cut the header off and left blank
  // patches.  Keep the frame still (the screen inside it still scrolls), and repaint after the keyboard moves.
  (function keepFrameStill() {
    var root = document.documentElement;
    root.classList.add('velo-native');
    function reset(e) { if (e && (e.scrollTop || e.scrollLeft)) { e.scrollTop = 0; e.scrollLeft = 0; } }
    function still() {
      try {
        reset(document.scrollingElement); reset(root); reset(document.body);
        ['.viewport', '.app-shell', '.screens'].forEach(function (s) { reset(document.querySelector(s)); });
      } catch (e) { /* ignore */ }
    }
    document.addEventListener('scroll', function (ev) {
      var t = ev.target;
      if (t === document || t === root || t === document.body ||
          (t && t.classList && (t.classList.contains('viewport') || t.classList.contains('app-shell') || t.classList.contains('screens')))) still();
    }, true);
    var timer = null;
    function settle(ms) {
      clearTimeout(timer);
      still(); forceRepaint();
      timer = setTimeout(function () { still(); forceRepaint(); }, ms || 350);
    }
    // visualViewport resizes when the keyboard opens/closes (its own event target, so forceRepaint's window 'resize' can't loop back here)
    try { if (window.visualViewport) window.visualViewport.addEventListener('resize', function () { settle(350); }); } catch (e) { /* ignore */ }
    document.addEventListener('focusin', function () { setTimeout(function () { settle(450); }, 250); });
    document.addEventListener('focusout', function () { setTimeout(function () { settle(350); }, 150); });
  })();

  // repaint nudges: when the page comes back to the front, and once after start-up
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { forceRepaint(); setTimeout(forceRepaint, 400); } });
  window.addEventListener('focus', function () { forceRepaint(); });
  window.addEventListener('load', function () { setTimeout(forceRepaint, 600); });

  // A call that was opened from a notification (ringing alert, Answer, Decline) is handed over by the native code.
  window.veloCheckNativeCall = function () {
    try {
      var A = window.VeloAndroid;
      if (!A || !A.takePendingCall) return;
      var s = A.takePendingCall();
      if (!s) return;
      var c = JSON.parse(s);
      if (window.veloHandleNativeCall) window.veloHandleNativeCall(c); else window.__veloPendingCall = c;   // app.js may not be ready yet
    } catch (e) { warn('native call', e); }
  };
  setInterval(window.veloCheckNativeCall, 1500);
  window.addEventListener('load', function () { setTimeout(window.veloCheckNativeCall, 300); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) window.veloCheckNativeCall(); });

  // Android 14+: once, explain and open the "full-screen notifications" switch so calls can open over the lock screen
  (function askFullScreenAlerts() {
    var n = 0;
    var t = setInterval(function () {
      if (++n > 180) { clearInterval(t); return; }
      if (!insideApp()) return;
      clearInterval(t);
      setTimeout(function () { try { if (window.VeloAndroid && window.VeloAndroid.askFullScreenOnce) window.VeloAndroid.askFullScreenOnce(); } catch (e) { /* ignore */ } }, 12000);
    }, 1000);
  })();

  // Once, a bit later (after the full-screen question): allow Velo to run without battery limits, so pushes arrive at once
  (function askBatteryAlerts() {
    var n = 0;
    var t = setInterval(function () {
      if (++n > 240) { clearInterval(t); return; }
      if (!insideApp()) return;
      clearInterval(t);
      setTimeout(function () { try { if (window.VeloAndroid && window.VeloAndroid.askBatteryOnce) window.VeloAndroid.askBatteryOnce(); } catch (e) { /* ignore */ } }, 30000);
    }, 1000);
  })();

  // Settings > Notifications: "Notification sound", "Call ringtone" and "Instant delivery (battery)" rows
  // (the rows are in index.html but hidden; they only make sense inside the Android app)
  (function settingsRows() {
    function A() { return window.VeloAndroid; }
    function paint() {
      try {
        var a = A();
        if (!a) return;
        [['soundRowMsg', 'soundValMsg', 'msg'], ['soundRowCall', 'soundValCall', 'call']].forEach(function (r) {
          var row = document.getElementById(r[0]), val = document.getElementById(r[1]);
          if (!row || !val || !a.soundLabel) return;
          row.style.display = ''; val.textContent = a.soundLabel(r[2]) + '  \u203A';
        });
        var b = document.getElementById('batteryRow'), bv = document.getElementById('batteryVal');
        if (b && bv && a.batteryUnrestricted) {
          b.style.display = '';
          bv.textContent = (a.batteryUnrestricted() ? 'On' : 'Tap to allow') + '  \u203A';
        }
        var nr = document.getElementById('notifyRow'), nv = document.getElementById('notifyVal');
        if (nr && nv && a.notifyStatus) { nr.style.display = ''; nv.textContent = 'Tap to test  \u203A'; }
      } catch (e) { warn('settings rows', e); }
    }
    function act(id) {
      var a = A();
      if (!a) return;
      try {
        if (id === 'soundRowMsg') a.chooseSound('msg');
        else if (id === 'soundRowCall') a.chooseSound('call');
        else if (id === 'batteryRow') a.openBatterySettings();
        else if (id === 'notifyRow') {
          var res = a.testNotification ? a.testNotification() : '';
          alert(res + '\n\n' + a.notifyStatus());
        }
      } catch (e) { warn('settings row', e); }
    }
    window.veloSoundChanged = paint;
    document.addEventListener('click', function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest('#soundRowMsg,#soundRowCall,#batteryRow,#notifyRow') : null;
      if (t) act(t.id);
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      var t = ev.target && ev.target.closest ? ev.target.closest('#soundRowMsg,#soundRowCall,#batteryRow,#notifyRow') : null;
      if (t) { ev.preventDefault(); act(t.id); }
    }, true);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) paint(); });   // coming back from the battery question
    window.addEventListener('load', function () { setTimeout(paint, 500); setTimeout(paint, 3000); });
    setInterval(paint, 5000);
  })();

  log('ready (Android native bridge)');
})();


/* Professional-app feel: no text selection, no long-press call-out outside typing fields (see velo-native.css, section 9). */
(function () {
  function typing(el) {
    var t = el && el.nodeType === 3 ? el.parentElement : el;
    return !!(t && t.closest && t.closest('input,textarea,[contenteditable="true"],[contenteditable=""]'));
  }
  document.addEventListener('contextmenu', function (e) { if (!typing(e.target)) e.preventDefault(); }, true);
  document.addEventListener('selectstart', function (e) { if (!typing(e.target)) e.preventDefault(); }, true);
  document.addEventListener('dragstart', function (e) { if (!typing(e.target)) e.preventDefault(); }, true);
})();
