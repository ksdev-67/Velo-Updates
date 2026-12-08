/* =============================================================================
   velo-popups.js  —  Velo 4.0: every pop-up gets an X, and tapping outside closes it.

   Works for the pop-ups that already exist in the page AND for the ones the app builds later
   (Velo Business forms, the report pop-up, ...). Nothing in app.js has to know about it.

   • Centre pop-ups (.modal-wrap): X in the corner + tap on the dark background.
     The X / background press the pop-up's own Cancel / Close button when it has one, so whatever
     clean-up that button does still happens; otherwise the pop-up is just hidden.
   • Bottom sheets (.sheet): X in the corner (the dark background already closed them).
   • Left alone on purpose: the app-password lock, the "waiting for Google" card and the running
     WhatsApp import. Closing those by accident would skip a lock or hide something still working.
   ========================================================================== */
(function () {
  'use strict';
  if (window.__veloPopups) return;
  window.__veloPopups = true;

  var X_SVG = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  var LOCKED = { passwordGateModal: 1, googleWaitModal: 1, importProgressModal: 1 };
  // Only a button whose WHOLE text is one of these counts as "close this pop-up" (never "Cancel order" and the like)
  var CANCEL_TEXT = /^(cancel|close|not now|later|no thanks|dismiss|skip|done|got it|ok)$/i;
  var SELECTOR = '.modal-wrap, .sheet, .vx-layer';

  function visible(el) {
    if (!el || el.disabled) return false;
    if (el.classList.contains('hidden')) return false;
    for (var p = el; p && p.nodeType === 1; p = p.parentElement) {
      if (p.classList.contains('hidden') || p.style.display === 'none') return false;
    }
    return true;
  }

  /** the button inside the pop-up that already means "close this" */
  function closeButton(card) {
    var explicit = card.querySelector('[data-dismiss]');
    if (explicit) return explicit;
    var btns = card.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.classList.contains('vx-x')) continue;
      if (CANCEL_TEXT.test((b.textContent || '').trim())) return b;
    }
    return null;
  }

  function cardOf(wrap) { return wrap.querySelector('.modal-card, .vx-card') || wrap; }

  /** can this pop-up be closed right now? (a pop-up that is mid-task hides its Cancel button) */
  function canClose(wrap) {
    if (LOCKED[wrap.id]) return false;
    if (wrap.classList.contains('sheet')) return true;
    var card = cardOf(wrap), b = closeButton(card);
    if (!b) return true;                       // no cancel button at all: hiding is all there is to do
    return visible(b);
  }

  function isOpen(wrap) {
    if (wrap.classList.contains('vx-layer')) return document.body.contains(wrap);
    return wrap.classList.contains('show');
  }

  function dismiss(wrap) {
    if (!wrap || !isOpen(wrap) || !canClose(wrap)) return;
    if (wrap.classList.contains('sheet')) {
      var ov = document.getElementById('sheetOverlay');
      if (ov) ov.click(); else wrap.classList.remove('show');
      return;
    }
    var b = closeButton(cardOf(wrap));
    if (b) b.click();
    if (isOpen(wrap) && !wrap.classList.contains('vx-layer')) wrap.classList.remove('show');
  }

  function refresh(wrap) {
    var x = wrap.querySelector(':scope > .vx-x, :scope > .modal-card > .vx-x, :scope > .vx-card > .vx-x');
    if (x) x.classList.toggle('vx-off', !canClose(wrap));
  }

  function hasOwnX(card) {
    return !!card.querySelector('.vx-x, [data-x], .modal-x, .close-x, [aria-label="Close"], .iv-close');
  }

  function decorate(wrap) {
    if (!wrap || wrap.__vxDone) return;
    if (LOCKED[wrap.id]) { wrap.__vxDone = true; return; }
    wrap.__vxDone = true;
    var isSheet = wrap.classList.contains('sheet');
    var host = isSheet ? wrap : cardOf(wrap);
    if (host === wrap && !isSheet) return;                      // no card to put an X in
    if (!hasOwnX(host)) {
      var x = document.createElement('button');
      x.type = 'button'; x.className = 'vx-x'; x.setAttribute('aria-label', 'Close'); x.innerHTML = X_SVG;
      x.addEventListener('click', function (e) { e.stopPropagation(); e.preventDefault(); dismiss(wrap); });
      host.appendChild(x);
    }
    refresh(wrap);
    // keep the X in step with the pop-up: it hides while the pop-up is busy and cannot be closed
    try {
      new MutationObserver(function () { refresh(wrap); })
        .observe(wrap, { subtree: true, attributes: true, attributeFilter: ['class', 'disabled', 'style'] });
    } catch (e) { /* ignore */ }
  }

  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches(SELECTOR)) decorate(root);
    if (root.querySelectorAll) { var list = root.querySelectorAll(SELECTOR); for (var i = 0; i < list.length; i++) decorate(list[i]); }
  }

  // tap on the dark background (the pop-up's own wrapper, not its card)
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.classList) return;
    if (t.classList.contains('modal-wrap') || t.classList.contains('vx-layer')) dismiss(t);
  }, true);

  // Escape (keyboards, Samsung DeX)
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = document.querySelectorAll('.modal-wrap.show');
    if (open.length) dismiss(open[open.length - 1]);
  });

  function start() {
    scan(document.body);
    try {
      new MutationObserver(function (list) {
        for (var i = 0; i < list.length; i++) {
          var add = list[i].addedNodes;
          for (var j = 0; j < add.length; j++) { var n = add[j]; if (n.nodeType === 1 && (n.matches(SELECTOR) || (n.firstElementChild && n.querySelector(SELECTOR)))) scan(n); }
        }
      }).observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  window.veloPopupsRescan = function () { scan(document.body); };
})();
