/* =============================================================================
   velo-morph.js  -  smooth chat thread updates.

   Before: every change in a chat (your message getting its server time, a tick turning blue, a reaction) threw the whole
   thread away and drew it again, so the message you had just sent flashed, restarted its animation, or seemed to
   disappear and come back. Now only what really changed is touched:
     window.veloMorph(container, html)   updates `container` to look like `html`, keeping every element that is still the same
     window.veloOnce(tag)                returns a filter: true the first time an element is seen for `tag`
                                         (elements that stay keep their click handlers, so they must not be given a second set)
   ========================================================================== */
(function () {
  'use strict';
  if (window.veloMorph) return;
  var KEEP = { fresh: 1, 'imp-in': 1, flash: 1, 'reply-hit': 1, 'rxp-hl': 1 };   // classes that run an animation: removing them would cut it short

  function keyOf(el) { return el.getAttribute && el.getAttribute('data-msg') ? 'm:' + el.getAttribute('data-msg') : (el.id ? '#' + el.id : ''); }

  function syncAttrs(o, n) {
    var i, a;
    for (i = o.attributes.length - 1; i >= 0; i--) {
      a = o.attributes[i];
      if (!n.hasAttribute(a.name) && a.name !== 'class') o.removeAttribute(a.name);
    }
    for (i = 0; i < n.attributes.length; i++) {
      a = n.attributes[i];
      if (a.name === 'class') continue;
      if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
    }
    var want = (n.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    (o.getAttribute('class') || '').split(/\s+/).forEach(function (c) { if (KEEP[c] && want.indexOf(c) < 0) want.push(c); });
    var cls = want.join(' ');
    if ((o.getAttribute('class') || '') !== cls) { if (cls) o.setAttribute('class', cls); else o.removeAttribute('class'); }
  }

  function morphEl(o, n) {
    if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) { o.parentNode.replaceChild(n, o); return n; }
    if (o.nodeType === 3 || o.nodeType === 8) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return o; }
    syncAttrs(o, n);
    if (o.nodeName === 'IMG' || o.nodeName === 'INPUT' || o.nodeName === 'TEXTAREA') return o;
    var oc = Array.prototype.slice.call(o.childNodes), nc = Array.prototype.slice.call(n.childNodes), i;
    for (i = 0; i < nc.length; i++) {
      if (i >= oc.length) o.appendChild(nc[i]);
      else morphEl(oc[i], nc[i]);
    }
    for (i = oc.length - 1; i >= nc.length; i--) o.removeChild(oc[i]);
    return o;
  }

  window.veloMorph = function (container, html) {
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    var next = Array.prototype.slice.call(tpl.content.children);
    var oldByKey = {};
    Array.prototype.forEach.call(container.children, function (el) { var k = keyOf(el); if (k) oldByKey[k] = el; });
    var ref = container.firstElementChild;
    next.forEach(function (n) {
      var k = keyOf(n), o = k ? oldByKey[k] : null;
      if (o && !o.isConnected) o = null;
      if (!k && ref && !keyOf(ref) && ref.nodeName === n.nodeName && ref.className.split(' ')[0] === n.className.split(' ')[0]) o = ref;
      if (o) {
        if (o !== ref) {
          if (ref && (ref.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING)) {
            while (ref && ref !== o) { var nx = ref.nextElementSibling; container.removeChild(ref); ref = nx; }   // elements that are gone
          } else container.insertBefore(o, ref);
        }
        var res = morphEl(o, n);
        ref = res.nextElementSibling;
      } else {
        container.insertBefore(n, ref);
      }
    });
    while (ref) { var nx2 = ref.nextElementSibling; container.removeChild(ref); ref = nx2; }
  };

  window.veloOnce = function (tag) {
    return function (el) {
      var b = el.__velo || (el.__velo = {});
      if (b[tag]) return false;
      b[tag] = true;
      return true;
    };
  };
})();
