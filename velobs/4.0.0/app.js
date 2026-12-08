'use strict';
/* =========================================================================
   VELO — app.js  (v1.6 — real Firebase backend)
   Loaded as <script type="module"> so Firebase's ES-module SDK can be
   imported directly here. Keep EVERYTHING in this one module script —
   splitting Firebase init across multiple type="module" blocks breaks
   variable scope (learned the hard way on the other KS projects).

   REAL (backed by Firebase, synced between users):
   - Auth: email/password sign up, log in, log out, session persistence
   - User profiles + Velo ID / username lookup ("Add contact by Velo ID")
   - 1:1 chats and group chats, participants, messages, unread counts
   - Read receipts (sent → read) and a live typing indicator

   STILL LOCAL / MOCK — flagged inline with "FIREBASE:" where relevant:
   - Photo & voice-note message CONTENT (the message itself sends, but the
     image/audio payload stays on your device until Storage is wired up)
   - Reactions, star, pin, mute, archive — per-device only for now
   - Channels, Calls and Status tabs — UI-only, not synced
   - The desktop QR/OTP device-link handshake — needs its own signalling
   ========================================================================= */

import { initializeApp } from "./vendor/firebase-10.13.2.js";
import {
  getAuth, signOut, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, reauthenticateWithPopup, signInWithCredential, reauthenticateWithCredential, deleteUser,
} from "./vendor/firebase-10.13.2.js";
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentSingleTabManager, getDocFromCache, getDocsFromCache, doc, setDoc, getDoc, deleteDoc, updateDoc, deleteField, runTransaction,
  collection, addDoc as _addDoc, query, where, limit, orderBy, onSnapshot, getDocs,
  serverTimestamp, increment, writeBatch, limitToLast, Timestamp, arrayUnion, arrayRemove,
} from "./vendor/firebase-10.13.2.js";

const firebaseConfig = {
  apiKey: "AIzaSyDkZREvbKNN9fK0XiTG43N1nILPzYNTd60",
  authDomain: "ksstudai-ksdev.firebaseapp.com",
  projectId: "ksstudai-ksdev",
  storageBucket: "ksstudai-ksdev.firebasestorage.app",
  messagingSenderId: "34014837965",
  appId: "1:34014837965:web:caca5212913b03b5ea7d84",
  measurementId: "G-N15SCHBFDC",
};
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);

/* ===================== VELO ANDROID APP — added by shared/prepare-web.mjs ==============   Google blocks its sign-in pop-up inside an Android WebView. Inside the app, window.VeloNative
   (native-bridge.js) shows the NATIVE Google account pop-up instead, and the result is handed to
   Firebase as a credential. On the website window.VeloNative does not exist, so nothing changes. */
const veloIsNative = () => !!(window.VeloNative && window.VeloNative.googleSignIn);
const veloApiUrl = (p) => (veloIsNative() ? API_BASE + p : p);
async function veloNativeCredential(provider, loginHint) {
  const scopes = (provider && typeof provider.getScopes === 'function') ? provider.getScopes() : [];
  const r = await window.VeloNative.googleSignIn({ scopes, loginHint });
  return { cred: GoogleAuthProvider.credential(r.idToken, r.accessToken || undefined), accessToken: r.accessToken || null };
}
async function veloSignIn(authInst, provider) {
  if (!veloIsNative()) return signInWithPopup(authInst, provider);
  const n = await veloNativeCredential(provider);
  const result = await signInWithCredential(authInst, n.cred);
  try { result.__veloAccessToken = n.accessToken; } catch (e) { /* ignore */ }
  return result;
}
async function veloReauth(user, provider) {
  if (!veloIsNative()) return reauthenticateWithPopup(user, provider);
  const n = await veloNativeCredential(provider, user && user.email);
  const result = await reauthenticateWithCredential(user, n.cred);
  try { result.__veloAccessToken = n.accessToken; } catch (e) { /* ignore */ }
  return result;
}
const veloCredFromResult = (result) => (result && result.__veloAccessToken) ? { accessToken: result.__veloAccessToken } : GoogleAuthProvider.credentialFromResult(result);
/* ===================== end of Android additions ===================== */

const db = (() => { try { return initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() }) }); } catch (e) { console.warn('Firestore local cache unavailable', e); return getFirestore(fbApp); } })();

// ---------------------------------------------------------------------
// Velo server (one-time codes + push notifications) and OneSignal
// ---------------------------------------------------------------------
const APP_KIND = 'business';                                   // 'velo' | 'business'
const APP_NAME = 'Velo Business';
// OneSignal dashboard → Settings → Keys & IDs. One OneSignal app serves ONE website address,
// so Velo Business needs its OWN OneSignal app (its own Site URL) — paste its App ID here.
const ONESIGNAL_APP_ID = 'f4e4d0ae-cdc9-40d4-8ba3-e90ad04d95cd';
const API_BASE = 'https://ks-velo-api.vercel.app';             // the Velo API project (api/otp.js + api/notify.js) on Vercel
// every chat message the app writes also tells the server, so the other person gets a push
const addDoc = async (ref, data) => {
  try { if (window.VeloSound && data && data.from && !data.system && !data.imported && auth.currentUser && data.from === auth.currentUser.uid && /\/messages$/.test((ref && ref.path) || '')) VeloSound.play('send'); } catch (e) { /* sound never blocks sending */ }   // plays at once, online or offline
  let res;
  if (data && !data.system && !data.imported && /^chats\/[^/]+\/messages$/.test((ref && ref.path) || '')) {
    res = doc(ref);                                                  // the message id is made first, so the push can leave at the same moment the message is saved
    try { pushAfterAdd(ref, res, data); } catch (e) { /* never block sending */ }
    setDoc(res, data).catch((err) => { console.error(err); try { toast('Message failed to send — check your connection.'); } catch (e) { /* ignore */ } });   // never waits for the server: the message shows at once, online or offline
  } else res = await _addDoc(ref, data);
  try { pushAfterAdd(ref, res, data); } catch (e) { /* never block sending */ }
  return res;
};
const googleProvider = new GoogleAuthProvider();
// Always show Google's own account chooser — never silently continue with
// whatever Google session happens to be cached in the browser, so "Edit"
// (and every fresh sign-in) genuinely lets the person pick a new email.
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Separate provider, only used for the Google Drive backup feature —
// keeps the ordinary sign-in popup from ever asking for Drive access.
// drive.file scope = the app can only see/manage files IT created, never
// the rest of the person's Drive.
const driveProvider = new GoogleAuthProvider();
driveProvider.addScope('https://www.googleapis.com/auth/drive.file');
driveProvider.setCustomParameters({ prompt: 'select_account' });
let driveAccessToken = null;
let driveTokenExpiresAt = 0;
// Firestore layout used below (create these two collections, no manual
// index needed — single-field equality queries are indexed automatically):
//   veloUsers/{uid}      → { name, email, phone, username, veloId, createdAt }
//   chats/{chatId}        → { participants:[uid,...], isGroup, name,
//                              lastMessage:{text,ts,from}, unreadBy:{uid:n} }
//   chats/{chatId}/messages/{id} → { from, text, ts, status, replyTo?, forwarded? }
//   chats/{chatId}/typing/{uid}  → { typing:bool, ts }
// Remember to set Firestore security rules restricting reads/writes to
// signed-in participants before this goes live.

// ---------------------------------------------------------------------
// tiny DOM helpers
// ---------------------------------------------------------------------
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const _ghost = {}; // guard: ids missing from index.html (e.g. openNewChatSheet) get a detached element instead of crashing the app
const byId = (id) => document.getElementById(id) || (_ghost[id] ||= document.createElement('div'));

function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// *bold*  -italic-  /highlight/ — always escaped FIRST so typed HTML stays inert.
// The opening mark must start a word and the closing mark must end one, so URLs
// (https://x.com/a/), dates (12/03/2026), "well-known" and "- bullet" are left alone.
function safeMediaSrc(u, kind) {
  const s = String(u || '');
  const ok = kind === 'video' ? /^data:video\//i : /^data:image\//i;
  return ok.test(s) ? escapeHTML(s) : '';
}
function initials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || name[0].toUpperCase();
}
const AV_CLASSES = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
function avatarClass(id) {
  id = String(id || '');
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AV_CLASSES[h % AV_CLASSES.length];
}
function photoById(id) {
  if (!state || !state.me) return '';
  if (id === 'me' || id === state.me.uid) return state.me.photo || '';
  if (contacts[id]) return contacts[id].photo || '';
  const ch = chats[id];
  if (ch && !ch.isGroup) { const o = otherParticipant(ch); return (o && o.photo) || ''; }
  return '';
}
function avatarHTML(id, name, size = 'av-sm') {
  if (chats[id] && chats[id].isNote) return `<div class="avatar ${size} c4"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg></div>`;
  const src = safeMediaSrc(photoById(id), 'image');
  if (src) return `<div class="avatar ${size} ${avatarClass(id)} has-photo"><img src="${src}" alt=""></div>`;
  return `<div class="avatar ${size} ${avatarClass(id)}">${escapeHTML(initials(name))}</div>`;
}
function setAvatar(el, id, name, size = 'av-sm') {
  if (!el) return;
  if (chats[id] && chats[id].isNote) { el.className = `avatar ${size} c4`; el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg>'; return; }
  const src = safeMediaSrc(photoById(id), 'image');
  el.className = `avatar ${size} ${avatarClass(id)}${src ? ' has-photo' : ''}`;
  if (src) el.innerHTML = `<img src="${src}" alt="">`; else el.textContent = initials(name);
}
function tsMillis(ts) {
  return (ts && typeof ts.toMillis === 'function') ? ts.toMillis() : Date.now();
}
function timeLabel(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function bubbleTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
let msgSeq = 1;
function nextId() { return 'm' + (msgSeq++); }
function previewText(m) {
  if (!m) return '';
  if (m.kind === 'image') return '📷 Photo' + (m.text ? ': ' + m.text : '');
  if (m.kind === 'voice') return '🎤 Voice message';
  if (m.kind === 'poll') return '📊 ' + (m.question || 'Poll');
  if (m.kind === 'order') return '🛒 Order ' + (m.orderId || '');
  return m.text || '';
}
function setBtnLoading(btn, loading) {
  if (!btn) return;
  btn.classList.toggle('loading', loading);
  btn.disabled = loading;
}
function friendlyAuthError(err) {
  const map = {
    'auth/too-many-requests': 'Too many attempts — please wait a moment and try again.',
    'auth/network-request-failed': 'Network error — check your connection.',
    'auth/popup-blocked': 'Your browser blocked the Google sign-in popup — allow popups and try again.',
    'auth/account-exists-with-different-credential': 'That email is already registered with a different sign-in method.',
    'auth/unauthorized-domain': "This website's domain isn't authorised in Firebase → Authentication → Settings.",
  };
  return map[err?.code] || err?.message || 'Something went wrong. Please try again.';
}

// ---------------------------------------------------------------------
// toast
// ---------------------------------------------------------------------
function toast(msg) {
  const wrap = byId('toastWrap');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, 2600);
}

// ---------------------------------------------------------------------
// generic confirm modal (replaces window.confirm — unreliable in WebViews)
// ---------------------------------------------------------------------
let pendingConfirm = null;
function confirmAction(title, text, onConfirm, okLabel = 'Delete', primary = false) {
  byId('confirmTitle').textContent = title;
  byId('confirmText').textContent = text;
  byId('confirmOkBtn').textContent = okLabel;
  byId('confirmOkBtn').className = 'btn ' + (primary ? 'btn-primary' : 'btn-danger');
  pendingConfirm = onConfirm;
  showModal('confirmModal');
}
byId('confirmCancelBtn').addEventListener('click', () => { pendingConfirm = null; hideModal('confirmModal'); });
byId('confirmOkBtn').addEventListener('click', () => {
  const fn = pendingConfirm; pendingConfirm = null;
  hideModal('confirmModal');
  if (fn) fn();
});

// ---------------------------------------------------------------------
// long-press / tap helper (used for chat rows and message bubbles)
// ---------------------------------------------------------------------
function bindLongPress(el, onLongPress, onTap) {
  let timer = null, moved = false, sx = 0, sy = 0;
  el.addEventListener('pointerdown', (e) => {
    moved = false; sx = e.clientX; sy = e.clientY;
    timer = setTimeout(() => { timer = null; if (navigator.vibrate) navigator.vibrate(12); onLongPress(); }, 420);
  });
  el.addEventListener('pointermove', (e) => {
    if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) {
      moved = true;
      if (timer) { clearTimeout(timer); timer = null; }
    }
  });
  el.addEventListener('pointerup', (e) => {
    if (timer) { clearTimeout(timer); timer = null; if (!moved && onTap) onTap(e); }
  });
  el.addEventListener('pointerleave', () => { if (timer) { clearTimeout(timer); timer = null; } });
}

// ---------------------------------------------------------------------
// local caches, populated entirely from Firestore — no seed/demo data
// ---------------------------------------------------------------------
const contacts = {};   // { [uid]: {id, name, username, phone, veloId} }
const chats = {};      // { [chatId]: {id, participants, isGroup, name, messages, unreadBy, lastMessage, pinned, muted, archived} }
const channels = {};   // local-only for now — see file header
let callLog = [];      // local-only for now — see file header
let contactsReady = false;   // true once the chat list (and so the contacts) has loaded after login

function chatIdFor(uidA, uidB) { return [uidA, uidB].sort().join('_'); }
function otherParticipant(chat) {
  if (!chat || chat.isGroup) return null;
  const uid = (chat.participants || []).find(p => p !== state.me?.uid);
  return uid ? contacts[uid] : null;
}
function chatDisplayName(chat) {
  if (!chat) return '';
  if (chat.isGroup) return chat.name || 'Group';
  const other = otherParticipant(chat);
  if (!other) return 'Unknown user';
  return contactNicknames[other.id] || other.name || 'Unknown user';
}

// ---------------------------------------------------------------------
// app state
// ---------------------------------------------------------------------
const state = {
  me: null,
  pendingGoogleUser: null, // { uid, email, name, photoURL } — set once Google returns an account, cleared once a Velo session actually starts
  currentChatId: null,
  currentProfileId: null,
  currentChannelId: null,
  profileReturnScreen: 'screen-main',
  replyTarget: null,
  longPressChatId: null,
  longPressMsg: null,
  forwardMessage: null,
  recording: false,
  callSeconds: 0,
  callInterval: null,
  callTimerHandle: null,
  unseenInThread: 0,
  peerTyping: {},
  renderedIds: {},
  editing: null,
};
let unsubChats = null, unsubMessages = null, unsubTyping = null;
const contactUnsubs = {};
function watchContact(uid) {
  if (!uid || contactUnsubs[uid]) return;
  contactUnsubs[uid] = onSnapshot(doc(db, 'veloUsers', uid), (snap) => {
    if (!snap.exists()) return;
    const prev = contacts[uid] || {}, next = Object.assign({ id: uid }, snap.data());
    contacts[uid] = next;
    const visual = prev.photo !== next.photo || prev.name !== next.name || prev.bio !== next.bio;
    if (visual) { renderChatList(byId('chatSearch').value); renderCallsList(); }
    const cur = chats[state.currentChatId];
    if (cur && !cur.isGroup && (cur.participants || []).includes(uid)) { refreshChatHeader(cur.id); if (prev.accountType !== next.accountType) shopSync(); }
    const prof = chats[state.currentProfileId];
    if (prof && !prof.isGroup && (prof.participants || []).includes(uid) && byId('screen-profile').classList.contains('active')) {
      if (visual) openProfile(prof.id, state.profileReturnScreen); else paintProfileStatus(prof);
    }
  }, () => {});
}
function detachAllListeners() {
  shop.cache = {}; shop.carts = {}; shop.sellerId = '';
  stopPresence();
  if (unsubCalls) { unsubCalls(); unsubCalls = null; }
  if (callSt.id || callSt.role) finishCall();
  Object.keys(contactUnsubs).forEach(k => { try { contactUnsubs[k](); } catch (e) {} delete contactUnsubs[k]; });
  if (unsubChats) { unsubChats(); unsubChats = null; }
  if (unsubMessages) { unsubMessages(); unsubMessages = null; }
  if (unsubTyping) { unsubTyping(); unsubTyping = null; }
  Object.keys(chats).forEach(k => delete chats[k]);
  Object.keys(contacts).forEach(k => delete contacts[k]);
  contactsReady = false;
}

// ---------------------------------------------------------------------
// screen navigation (with slide animation + bottom-nav indicator)
// ---------------------------------------------------------------------
const FRIENDLY_NAME = {};
const SCREEN_PRERENDER = {
  'screen-archived': () => renderArchivedList(),
  'screen-channels': () => renderChannelsList(),
  'screen-starred':  () => renderStarredList(),
};
const mqDesktop = window.matchMedia('(min-width: 980px)');
function isDesktop() { return false; }   // phone app screen: one phone-sized layout, no desktop layout
const AUTH_SCREENS = new Set(['screen-welcome', 'screen-login', 'screen-register', 'screen-success']);
const RIGHT_PANE = new Set(['screen-chat', 'screen-profile', 'screen-channel-feed', 'screen-empty', 'screen-biz-page']);
let focusScreenId = 'screen-welcome';
function showScreen(id, opts = {}) {
  const target = byId(id);
  if (!target || !target.classList.contains('screen')) {
    toast((FRIENDLY_NAME[id] || 'That screen') + ' — coming soon');
    return;
  }
  if (SCREEN_PRERENDER[id]) SCREEN_PRERENDER[id]();
  const direction = opts.direction === 'back' ? 'nav-back' : 'nav-forward';
  const isAuth = AUTH_SCREENS.has(id);
  const clear = (el) => el.classList.remove('active', 'nav-forward', 'nav-back');
  document.body.classList.toggle('in-app', !isAuth);
  focusScreenId = id;
  const dual = isDesktop() && !isAuth;
  const isRight = RIGHT_PANE.has(id);
  if (dual) {
    $$('.screen').forEach(el => {
      el.classList.toggle('pane-right', RIGHT_PANE.has(el.id));
      if (AUTH_SCREENS.has(el.id) || RIGHT_PANE.has(el.id) === isRight) clear(el);
    });
    target.classList.add('active', direction);
    const actives = $$('.screen.active');
    if (!actives.some(el => !RIGHT_PANE.has(el.id))) byId('screen-main').classList.add('active');
    if (!actives.some(el => RIGHT_PANE.has(el.id))) byId('screen-empty').classList.add('active');
  } else {
    $$('.screen').forEach(clear);
    target.classList.add('active', direction);
  }
  target.scrollTop = 0;
  if (!dual || !isRight) {
    $$('.nav-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === id));
    $$('.drawer-item').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === id));
  }
  $$('.screen.active').forEach(syncNavIndicator);
}
function applyLayoutMode() {
  document.body.classList.toggle('desk', isDesktop());
  if (state && state.me) showScreen(focusScreenId);
}
mqDesktop.addEventListener('change', applyLayoutMode);
function goBack(id) { showScreen(id, { direction: 'back' }); }
function syncNavIndicator(screenEl) {
  const nav = screenEl.querySelector('.bottom-nav');
  if (!nav) return;
  const active = nav.querySelector('.nav-btn.active');
  const indicator = nav.querySelector('.nav-indicator');
  if (!active || !indicator) return;
  indicator.style.width = (active.offsetWidth * 0.5) + 'px';
  indicator.style.transform = `translateX(${active.offsetLeft + active.offsetWidth * 0.25}px)`;
}
window.addEventListener('resize', () => {
  const active = $('.screen.active');
  if (active) syncNavIndicator(active);
});

// ---------------------------------------------------------------------
// drawer
// ---------------------------------------------------------------------
function openDrawer() {
  byId('drawer').classList.add('show');
  byId('drawerOverlay').classList.add('show');
}
function closeDrawer() {
  byId('drawer').classList.remove('show');
  byId('drawerOverlay').classList.remove('show');
}
byId('openDrawerBtn').addEventListener('click', openDrawer);
byId('drawerOverlay').addEventListener('click', closeDrawer);
$$('.drawer-item').forEach(item => {
  item.addEventListener('click', () => { closeDrawer(); showScreen(item.dataset.tab); });
});
byId('drawerUserRow').addEventListener('click', () => { closeDrawer(); showScreen('screen-account'); });

// ---------------------------------------------------------------------
// generic sheet manager (new-chat / attach / message actions / chat actions)
// ---------------------------------------------------------------------
let openSheetEl = null;
function openSheetById(id) {
  if (openSheetEl) openSheetEl.classList.remove('show');
  openSheetEl = byId(id);
  openSheetEl.classList.add('show');
  byId('sheetOverlay').classList.add('show');
}
function closeOpenSheet() {
  if (openSheetEl) openSheetEl.classList.remove('show');
  openSheetEl = null;
  byId('sheetOverlay').classList.remove('show');
}
byId('sheetOverlay').addEventListener('click', closeOpenSheet);

byId('sheetNewChat').addEventListener('click', () => { closeOpenSheet(); openAddContact(); });
byId('sheetNewGroup').addEventListener('click', () => { closeOpenSheet(); openGroupModal(); });
byId('sheetNewChannel').addEventListener('click', () => { closeOpenSheet(); createChannel(); });
byId('sheetNewStatus').addEventListener('click', () => { closeOpenSheet(); showScreen('screen-status'); byId('statusFileInput').click(); });
byId('sheetImportWa').addEventListener('click', () => { closeOpenSheet(); openImportModal(null); });
byId('openMoreMain').addEventListener('click', () => openSheetById('newChatSheet'));
byId('openCameraTip').addEventListener('click', () => toast('Camera — coming soon'));

byId('openAttachSheet').addEventListener('click', () => openSheetById('attachSheet'));
byId('attachPhoto').addEventListener('click', () => { closeOpenSheet(); byId('imageFileInput').click(); });
byId('attachImportWa').addEventListener('click', () => { closeOpenSheet(); openImportModal(state.currentChatId); });

// ---------------------------------------------------------------------
// generic modal show/hide
// ---------------------------------------------------------------------
function showModal(id) { byId(id).classList.add('show'); }
function hideModal(id) { byId(id).classList.remove('show'); }

// ---------------------------------------------------------------------
// add a contact by Velo ID / username, and the shared "forward" picker
// ---------------------------------------------------------------------
let modalMode = 'newchat';
function openNewChatModal(mode) {
  modalMode = mode || 'newchat';
  byId('newChatModalTitle').textContent = modalMode === 'forward' ? 'Forward to…' : 'New Chat';
  byId('newChatModalSub').textContent = modalMode === 'forward'
    ? 'Enter their Velo ID, phone number, or @username to forward this message.'
    : 'Enter their Velo ID, phone number, or @username.';
  byId('newChatNameField').classList.toggle('hidden', modalMode === 'forward');
  byId('newChatNameInput').value = '';
  byId('newChatSearchInput').value = '';
  byId('newChatResults').innerHTML = '';
  showModal('newChatModal');
  setTimeout(() => byId('newChatSearchInput').focus(), 50);
}
async function findUserByVeloId(id) {
  const q = query(collection(db, 'veloUsers'), where('veloId', '==', id), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return Object.assign({ id: d.id }, d.data());
}
async function findUserByUsername(u) {
  const q = query(collection(db, 'veloUsers'), where('username', '==', u), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return Object.assign({ id: d.id }, d.data());
}
async function findUserByPhone(p) {
  const q = query(collection(db, 'veloUsers'), where('phone', '==', p), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const d = snap.docs[0];
  return Object.assign({ id: d.id }, d.data());
}
const contactNicknames = (() => { try { return JSON.parse(localStorage.getItem('velo:nicknames') || '{}'); } catch { return {}; } })();
function setContactNickname(uid, name) {
  if (name) contactNicknames[uid] = name; else delete contactNicknames[uid];
  localStorage.setItem('velo:nicknames', JSON.stringify(contactNicknames));
  renderCallsList();                                     // the Calls tab shows the name you saved for them
  if (state.me && state.me.uid) {
    updateDoc(doc(db, 'veloUsers', state.me.uid), { ['contactNames.' + uid]: name ? name : deleteField() }).catch(() => {});
  }
}
let searchBusy = false;
async function performVeloSearch() {
  const raw = byId('newChatSearchInput').value.trim();
  if (!raw) { toast('Enter a Velo ID, phone number, or username'); return; }
  if (searchBusy) return;
  searchBusy = true;
  byId('newChatResults').innerHTML = `<div class="search-hint">Searching…</div>`;
  try {
    let user;
    if (raw.startsWith('@')) user = await findUserByUsername(raw.slice(1));
    else if (/^\d{5}$/.test(raw)) user = await findUserByVeloId(raw);
    else if (/[\d+][\d\s()-]{5,}$/.test(raw)) user = await findUserByPhone(raw.replace(/\s+/g, ' ').trim());
    else user = await findUserByUsername(raw);
    if (!user) { byId('newChatResults').innerHTML = `<div class="search-hint">No Velo user found. Double-check the ID, phone number, or username.</div>`; return; }
    if (user.id === state.me.uid) { byId('newChatResults').innerHTML = `<div class="search-hint">That's you!</div>`; return; }
    contacts[user.id] = user;
    byId('newChatResults').innerHTML = `
      <div class="search-result" id="searchResultRow" style="cursor:pointer;">
        ${avatarHTML(user.id, user.name, 'av-sm')}
        <div class="mid"><div class="name">${escapeHTML(user.name)}</div><div class="sub">@${escapeHTML(user.username)} · Velo ID ${escapeHTML(user.veloId)}</div></div>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>
      </div>`;
    byId('searchResultRow').addEventListener('click', () => {
      const nickname = byId('newChatNameInput').value.trim();
      if (nickname && modalMode !== 'forward') setContactNickname(user.id, nickname);
      handleFoundUser(user.id);
    });
  } catch (err) {
    console.error(err);
    const k = fsErrKind(err);
    byId('newChatResults').innerHTML = `<div class="search-hint">${k === 'network' ? 'Search failed — check your connection.' : k === 'rules' ? 'Search was refused by the server (permission-denied). The Firestore rules must let signed-in users read veloUsers.' : 'Search failed — ' + escapeHTML(String((err && err.message) || 'unknown error').slice(0, 120))}</div>`;
  } finally {
    searchBusy = false;
  }
}
async function handleFoundUser(otherUid) {
  hideModal('newChatModal');
  const chat = await getOrCreateChat1to1(otherUid);
  if (modalMode === 'forward' && state.forwardMessage) {
    const orig = state.forwardMessage;
    try {
      await addDoc(collection(db, 'chats', chat.id, 'messages'), {
        from: state.me.uid, text: orig.text || '', ts: serverTimestamp(), status: 'sent', forwarded: true,
      });
      await updateDoc(doc(db, 'chats', chat.id), {
        lastMessage: { text: orig.text || '', ts: serverTimestamp(), from: state.me.uid },
        ['unreadBy.' + otherUid]: increment(1),
      });
      toast('Forwarded');
    } catch (err) { console.error(err); toast('Could not forward — check your connection.'); }
    state.forwardMessage = null;
  }
  openChat(chat.id);
}
byId('newChatSearchBtn').addEventListener('click', performVeloSearch);
byId('newChatSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') performVeloSearch(); });
byId('closeNewChatModal').addEventListener('click', () => hideModal('newChatModal'));

async function getOrCreateChat1to1(otherUid) {
  const chatId = chatIdFor(state.me.uid, otherUid);
  if (!contacts[otherUid]) { try { let p = null; try { p = await getDocFromCache(doc(db, 'veloUsers', otherUid)); } catch (e2) { p = null; } if (!p || !p.exists()) p = await getDoc(doc(db, 'veloUsers', otherUid)); if (p.exists()) contacts[otherUid] = Object.assign({ id: otherUid }, p.data()); } catch (e) {} }
  if (!chats[chatId]) {
    const ref = doc(db, 'chats', chatId);
    let snap = null;
    // Many rule sets refuse to read a chat that doesn't exist yet — that must not stop us creating it.
    try { snap = await getDoc(ref); } catch (e) { if (fsErrKind(e) !== 'rules') throw e; }
    const have = !!(snap && snap.exists());
    if (!have) {
      if (snap) await setDoc(ref, { participants: [state.me.uid, otherUid], isGroup: false, createdAt: serverTimestamp(), lastMessage: null });
      else await setDoc(ref, { participants: [state.me.uid, otherUid], isGroup: false }, { merge: true });   // couldn't check → don't overwrite anything that may exist
    }
    chats[chatId] = Object.assign({ id: chatId, participants: [state.me.uid, otherUid], isGroup: false, messages: [],
      pinned: false, muted: false, archived: false, unreadBy: {} }, have ? snap.data() : {});
  }
  return chats[chatId];
}

// ---------------------------------------------------------------------
// new group modal
// ---------------------------------------------------------------------
let groupSelected = new Set();
function openGroupModal(preselectId) {
  groupSelected = new Set(preselectId ? [preselectId] : []);
  byId('groupNameInput').value = '';
  byId('groupSearchInput').value = '';
  renderGroupContacts('');
  showModal('groupModal');
}
function renderGroupContacts(query) {
  const q = query.trim().toLowerCase();
  const list = Object.values(contacts).filter(c => !q || c.name.toLowerCase().includes(q));
  byId('groupContactList').innerHTML = list.length ? list.map(c => `
    <button class="chat-row" data-pick="${c.id}">
      ${avatarHTML(c.id, c.name, 'av-sm')}
      <div class="mid"><div class="top-line"><span class="name">${escapeHTML(c.name)}</span></div></div>
      <span style="color:var(--accent-1); font-weight:800; width:18px; text-align:center;">${groupSelected.has(c.id) ? '✓' : ''}</span>
    </button>`).join('') : `<div class="search-hint">Start a chat with someone by Velo ID first — you can add them to a group after.</div>`;
  $$('#groupContactList [data-pick]').forEach(btn => btn.addEventListener('click', () => {
    const id = btn.dataset.pick;
    groupSelected.has(id) ? groupSelected.delete(id) : groupSelected.add(id);
    renderGroupContacts(byId('groupSearchInput').value);
  }));
}
byId('groupSearchInput').addEventListener('input', (e) => renderGroupContacts(e.target.value));
byId('closeGroupModal').addEventListener('click', () => hideModal('groupModal'));
byId('createGroupBtn').addEventListener('click', async () => {
  const name = byId('groupNameInput').value.trim();
  if (!name || groupSelected.size === 0) { toast('Add a group name and at least one member'); return; }
  setBtnLoading(byId('createGroupBtn'), true);
  try {
    const participants = [state.me.uid, ...Array.from(groupSelected)];
    const introText = `${state.me.name} created the group "${name}"`;
    const ref = await addDoc(collection(db, 'chats'), {
      participants, isGroup: true, name, createdAt: serverTimestamp(),
      lastMessage: { text: introText, ts: serverTimestamp(), from: state.me.uid },
    });
    await addDoc(collection(db, 'chats', ref.id, 'messages'), { system: true, text: introText, ts: serverTimestamp() });
    chats[ref.id] = { id: ref.id, participants, isGroup: true, name, messages: [{ id: nextId(), system: true, text: introText, ts: Date.now() }],
      pinned: false, muted: false, archived: false, unreadBy: {} };
    hideModal('groupModal');
    toast('Group created');
    openChat(ref.id);
  } catch (err) {
    console.error(err);
    toast('Could not create the group — check your connection.');
  } finally {
    setBtnLoading(byId('createGroupBtn'), false);
  }
});

// ---------------------------------------------------------------------
// password show/hide (login + register)
// ---------------------------------------------------------------------
$$('[data-toggle-pw]').forEach(eye => {
  eye.addEventListener('click', () => {
    const input = byId(eye.dataset.togglePw);
    input.type = input.type === 'password' ? 'text' : 'password';
  });
});

// ---------------------------------------------------------------------
// pin-style boxes (Velo ID login field + desktop OTP) — auto-advance
// ---------------------------------------------------------------------
function wirePinRow(row) {
  const inputs = $$('input', row);
  inputs.forEach((inp, i) => {
    inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/[^0-9]/g, '').slice(0, 1);
      if (inp.value && inputs[i + 1]) inputs[i + 1].focus();
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !inp.value && inputs[i - 1]) inputs[i - 1].focus();
    });
  });
}
wirePinRow(byId('loginVeloId'));
function readPin(row) { return $$('input', row).map(i => i.value).join(''); }

// ---------------------------------------------------------------------
// Region — picked once on the Welcome screen; the phone fields on
// Login/Sign Up just display the matching code, they don't re-ask.
// ---------------------------------------------------------------------
const COUNTRIES = [
  { iso: 'LK', n: 'Sri Lanka', c: '+94', min: 9, max: 9 },
  { iso: 'DE', n: 'Germany', c: '+49', min: 10, max: 11 },
  { iso: 'US', n: 'USA', c: '+1', min: 10, max: 10 },
  { iso: 'FR', n: 'France', c: '+33', min: 9, max: 9 },
  { iso: 'GB', n: 'UK', c: '+44', min: 10, max: 10 },
  { iso: 'JP', n: 'Japan', c: '+81', min: 9, max: 10 },
  { iso: 'IN', n: 'India', c: '+91', min: 10, max: 10 },
  { iso: 'AU', n: 'Australia', c: '+61', min: 9, max: 9 },
  { iso: 'AE', n: 'UAE', c: '+971', min: 9, max: 9 },
  { iso: 'SG', n: 'Singapore', c: '+65', min: 8, max: 8 },
  { iso: 'MY', n: 'Malaysia', c: '+60', min: 9, max: 10 },
  { iso: 'PK', n: 'Pakistan', c: '+92', min: 10, max: 10 },
  { iso: 'BD', n: 'Bangladesh', c: '+880', min: 10, max: 10 },
  { iso: 'NP', n: 'Nepal', c: '+977', min: 10, max: 10 },
  { iso: 'MV', n: 'Maldives', c: '+960', min: 7, max: 7 },
  { iso: 'SA', n: 'Saudi Arabia', c: '+966', min: 9, max: 9 },
  { iso: 'QA', n: 'Qatar', c: '+974', min: 8, max: 8 },
];
function ccInfo(code) { return COUNTRIES.find(c => c.c === code) || { iso: '', n: '', c: code, min: 6, max: 14 }; }
// digits only, never starts with 0, capped to the country's real length
function cleanPhone(raw, info) { return String(raw || '').replace(/\D/g, '').replace(/^0+/, '').slice(0, info.max); }
function phoneLenText(info) { return info.min === info.max ? String(info.max) : info.min + '–' + info.max; }
// "+94 0771234567" and "+94 771234567" are the same number
function canonPhone(str) {
  const t = String(str || '').trim();
  const m = t.match(/^(\+\d{1,3})\s+(.*)$/);
  if (!m) return t.replace(/[^\d+]/g, '');
  return m[1] + m[2].replace(/\D/g, '').replace(/^0+/, '');
}
function buildCountrySelect(sel) {
  sel.innerHTML = COUNTRIES.map(c => `<option value="${c.c}" title="${c.n}">${c.iso} ${c.c}</option>`).join('');
}
['loginCc', 'regCc', 'acCc'].forEach(id => { const el = byId(id); if (el) buildCountrySelect(el); });
function bindPhoneField(inputId, selectId, onChange) {
  const inp = byId(inputId), sel = byId(selectId);
  const apply = () => {
    const info = ccInfo(sel.value);
    const cleaned = cleanPhone(inp.value, info);
    if (cleaned !== inp.value) inp.value = cleaned;
    inp.placeholder = phoneLenText(info) + ' digits';
  };
  inp.addEventListener('input', () => { apply(); if (onChange) onChange(); });
  sel.addEventListener('change', () => { apply(); if (onChange) onChange(); });
  apply();
}
function applyRegionCode(code) {
  ['loginCc', 'regCc', 'acCc'].forEach(id => {
    const el = byId(id);
    if (el && Array.from(el.options).some(o => o.value === code)) el.value = code;
    el.dispatchEvent(new Event('change'));
  });
}
bindPhoneField('loginPhone', 'loginCc');
bindPhoneField('regPhone', 'regCc');
byId('regionSelect').addEventListener('change', () => {
  const opt = byId('regionSelect').selectedOptions[0];
  localStorage.setItem('velo:region', JSON.stringify({ code: opt.value, country: opt.dataset.country }));
  applyRegionCode(opt.value);
});
(function restoreRegion() {
  try {
    const saved = JSON.parse(localStorage.getItem('velo:region') || 'null');
    if (saved) {
      byId('regionSelect').value = saved.code;
      applyRegionCode(saved.code);
    } else {
      applyRegionCode(byId('regionSelect').value);
    }
  } catch { applyRegionCode(byId('regionSelect').value); }
})();

// ---------------------------------------------------------------------
// auth — Continue With Google (real identity verification for both
// pages). Login also accepts a Velo ID or phone number as a shortcut
// to find the account, but Google is still what actually proves it's
// yours — typing an ID never logs anyone in on its own.
// ---------------------------------------------------------------------
// Firestore errors → one of: 'rules' (permission-denied), 'network' (offline / unavailable), 'other'
function fsErrKind(e) {
  const c = String((e && e.code) || '');
  if (/permission-denied|unauthenticated/.test(c)) return 'rules';
  if (/unavailable|deadline-exceeded|network|cancelled/.test(c) || (typeof navigator !== 'undefined' && navigator.onLine === false)) return 'network';
  return 'other';
}
// Sequential Velo IDs, 00000 → 99999: the next account always gets "last Velo ID created + 1".
// 00000 is Velo Support, so the first ever sign-up gets 00001. The last ID is kept in one small
// counter doc and claimed atomically (so two people signing up at once never get the same ID); if
// that doc doesn't exist yet it is started from the highest Velo ID that already exists, and if the
// counter can't be used at all we still fall back to "highest existing ID + 1".
const VELO_ID_MAX = 99999;
async function highestVeloIdNum() {
  try {
    const snap = await getDocs(query(collection(db, 'veloUsers'), orderBy('veloId', 'desc'), limit(1)));
    if (snap.empty) return 0;                                  // nobody yet → the last ID is 00000 (Velo Support)
    const n = parseInt(snap.docs[0].data().veloId, 10);
    return isNaN(n) ? 0 : n;
  } catch (e) { console.warn('Could not read the last Velo ID', e); return null; }
}
async function generateUniqueVeloId() {
  const counterRef = doc(db, 'veloMeta', 'idCounter');
  let seed = null, counterOk = true, base = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    let n = null;
    if (counterOk) {
      try {
        n = await runTransaction(db, async (tx) => {
          const snap = await tx.get(counterRef);
          let next = snap.exists() ? parseInt(snap.data().next, 10) : NaN;
          if (isNaN(next)) {
            if (seed === null) { const hi = await highestVeloIdNum(); seed = (hi === null ? 0 : hi) + 1; }
            next = seed;
          }
          next = Math.max(1, next);
          tx.set(counterRef, { next: next + 1 }, { merge: true });
          return next;
        });
      } catch (e) { console.warn('Velo ID counter unavailable — using "last ID + 1"', e); counterOk = false; }
    }
    if (n === null) {
      if (base === null) { const hi = await highestVeloIdNum(); if (hi === null) throw new Error("Couldn't create your Velo ID right now — please try again."); base = hi + 1; }
      n = Math.max(1, base) + attempt;
    }
    if (n > VELO_ID_MAX) throw new Error('All Velo IDs (00000–99999) are taken.');
    const id = String(n).padStart(5, '0');
    let taken = false;
    try { taken = !!(await findUserByVeloId(id)); } catch (e) {}
    if (!taken) return id;                                      // otherwise (legacy / hand-made ID) move on to the next one
  }
  throw new Error("Couldn't create your Velo ID right now — please try again.");
}
async function createProfileFromGoogle({ uid, email, phone, first, last, username }) {
  const name = [first, last].filter(Boolean).join(' ') || 'New User';
  const veloId = await generateUniqueVeloId();
  let uname = username || (name.toLowerCase().replace(/[^a-z0-9._]/g, '') || 'user');
  if (!username && await findUserByUsername(uname)) uname = uname + veloId;
  const profile = {
    uid, name, email, phone,
    username: uname,
    veloId, createdAt: serverTimestamp(),
    accountType: 'business',
    ...newAccountFields('business'),
  };
  await setDoc(doc(db, 'veloUsers', uid), profile);
  state.me = profile;
  return profile;
}
/* Every account document carries the same fields (you can see them in the Firestore console):
   accountType, bio, businessSince, contactNames, createdAt, email, hideSeen, lastSeen, name, online, phone, photo, uid, username, veloId.
   New accounts get all of them when they sign up. Accounts made earlier get whatever is missing the next time they open the app —
   only the missing ones are added; nothing that already has a value is ever changed. */
const DEFAULT_ACCOUNT_TYPE = 'business';
const newAccountFields = (type) => ({ bio: '', photo: '', contactNames: {}, hideSeen: false, online: false, lastSeen: serverTimestamp(), businessSince: type === 'business' ? serverTimestamp() : null });
async function ensureUserFields() {
  const me = state.me, cu = auth.currentUser;
  if (!me || !me.uid || !cu || cu.uid !== me.uid) return;
  const add = {}, loc = {}, miss = k => me[k] === undefined;
  const put = (k, w, l) => { add[k] = w; loc[k] = l === undefined ? w : l; };
  const nowTs = () => Timestamp.now();
  if (miss('uid')) put('uid', me.uid);
  if (miss('name')) put('name', cu.displayName || 'New User');
  if (miss('email')) put('email', cu.email || '');
  if (miss('phone')) put('phone', '');
  if (miss('bio')) put('bio', '');
  if (miss('photo')) put('photo', '');
  if (miss('accountType')) put('accountType', DEFAULT_ACCOUNT_TYPE);
  const isBiz = (add.accountType || me.accountType) === 'business';
  if (isBiz && !me.businessSince) put('businessSince', serverTimestamp(), nowTs());   // someone switching from a normal account is handled when they enter Business
  if (miss('contactNames')) put('contactNames', {});
  if (miss('createdAt')) { const ms = Date.parse(cu.metadata && cu.metadata.creationTime); put('createdAt', isNaN(ms) ? serverTimestamp() : Timestamp.fromMillis(ms), isNaN(ms) ? nowTs() : undefined); }
  if (miss('hideSeen')) put('hideSeen', false);
  if (miss('online')) put('online', false);
  if (miss('lastSeen')) put('lastSeen', serverTimestamp(), nowTs());
  Object.assign(me, loc);                                    // the app sees them straight away
  try {
    if (!me.veloId) { const id = await generateUniqueVeloId(); put('veloId', id); me.veloId = id; }
    if (!me.username) {
      const base = String(me.name || 'user').toLowerCase().replace(/[^a-z0-9._]/g, '') || 'user';
      const un = (await findUserByUsername(base)) ? base + (me.veloId || Math.floor(1000 + Math.random() * 9000)) : base;
      put('username', un); me.username = un;
    }
  } catch (e) { console.warn('Could not create the Velo ID / username yet', e); }
  if (!Object.keys(add).length) return;
  const ref = doc(db, 'veloUsers', me.uid);
  try { await updateDoc(ref, add); }
  catch (e) {                                                // one field the rules refuse must not block the others
    console.warn('Profile fields (all at once):', e);
    for (const [k, v] of Object.entries(add)) { try { await updateDoc(ref, { [k]: v }); } catch (e2) { console.warn('Profile field skipped:', k, e2 && e2.code); } }
  }
}
async function logoutAccount() {
  if (state.me && state.me.uid) localStorage.removeItem('velo:verified:' + state.me.uid);
  await signOut(auth);
  stopBanWatch();
  state.me = null;
  state.pendingGoogleUser = null;
  paintGoogleUI('');
  paintGoogleUI('Reg');
  hideRegisterFields();
  detachAllListeners();
}

async function googleSignIn(withDrive = false) {
  if (withDrive) driveProvider.setCustomParameters({ prompt: 'select_account' });
  const cred = await veloSignIn(auth, withDrive ? driveProvider : googleProvider);
  if (withDrive) {
    // The one-time Drive consent happens here, during sign-up. Keep the token for this session's first backup.
    const gc = veloCredFromResult(cred);
    if (gc && gc.accessToken) { driveAccessToken = gc.accessToken; driveTokenExpiresAt = Date.now() + 50 * 60 * 1000; }
  }
  const u = cred.user;
  state.pendingGoogleUser = { uid: u.uid, email: u.email, name: u.displayName || '', photoURL: u.photoURL || '' };
  paintGoogleUI('');
  paintGoogleUI('Reg');
}
// suffix '' = Login page's elements, 'Reg' = Sign Up page's elements —
// both mirror the same state.pendingGoogleUser so either page shows the
// verified email as soon as it's picked, whichever page triggered it.
function paintGoogleUI(suffix) {
  const btn = byId('googleSignInBtn' + suffix);
  const panel = byId('googleConfirmPanel' + suffix);
  const g = state.pendingGoogleUser;
  if (!g) { btn.classList.remove('hidden'); panel.classList.add('hidden'); return; }
  byId('googleConfirmEmail' + suffix).textContent = g.email;
  const av = byId('googleConfirmAvatar' + suffix);
  if (g.photoURL) { av.referrerPolicy = 'no-referrer'; av.onerror = () => { av.style.display = 'none'; }; av.src = g.photoURL; av.style.display = ''; } else { av.style.display = 'none'; }
  btn.classList.add('hidden');
  panel.classList.remove('hidden');
}
let googleAttempt = 0;
function wireGoogleButtons(suffix, onVerified) {
  const run = async (btn) => {
    const attempt = ++googleAttempt;
    setBtnLoading(btn, true);
    // open Google's pop-up first (must happen inside the tap), then show Velo's own card over the page
    const pending = googleSignIn(suffix === 'Reg');
    byId('gwaitSub').textContent = suffix === 'Reg'
      ? 'Choose your Google account in the pop-up. Google will also ask once for Google Drive access (for chat backups).'
      : "Choose your Google account in the Google pop-up window. This screen updates by itself when you're done.";
    showModal('googleWaitModal');
    try {
      await pending;
      if (attempt !== googleAttempt) { signOut(auth).catch(() => {}); state.pendingGoogleUser = null; return; }   // cancelled while open
      if (onVerified) await onVerified(state.pendingGoogleUser);
    } catch (err) {
      if (attempt !== googleAttempt) return;
      if (err?.code === 'auth/popup-blocked') toast('Your browser blocked the Google pop-up — allow pop-ups for this site, then tap again.');
      else if (err?.code !== 'auth/popup-closed-by-user' && err?.code !== 'auth/cancelled-popup-request') toast(friendlyAuthError(err));
    } finally {
      if (attempt === googleAttempt) hideModal('googleWaitModal');
      setBtnLoading(btn, false);
    }
  };
  byId('googleSignInBtn' + suffix).addEventListener('click', () => run(byId('googleSignInBtn' + suffix)));
  byId('googleEditBtn' + suffix).addEventListener('click', () => run(byId('googleEditBtn' + suffix)));
}

// ---------------------------------------------------------------------
// Sign Up — Google only verifies the Gmail is real; it can't create an
// account by itself. If that Google account already has a Velo profile
// we just continue straight into the app; otherwise we reveal the rest
// of the sign-up form so they can finish creating one.
// ---------------------------------------------------------------------
function revealRegisterFields(g) {
  byId('regDetailsFields').classList.remove('hidden');
  byId('regSubmit').classList.remove('hidden');
  const parts = (g.name || '').trim().split(/\s+/);
  if (!byId('regFirst').value) byId('regFirst').value = parts[0] || '';
  if (!byId('regLast').value) byId('regLast').value = parts.slice(1).join(' ') || '';
}
function hideRegisterFields() {
  byId('regDetailsFields').classList.add('hidden');
  byId('regSubmit').classList.add('hidden');
}
async function handleGoogleVerifiedForSignup(g) {
  const snap = await getDoc(doc(db, 'veloUsers', g.uid));
  if (snap.exists()) {
    // already a real Velo account — nothing left to "sign up" for
    toast('You already have a Velo account — please log in with your Velo ID and phone.');
    showScreen('screen-login');
  } else {
    revealRegisterFields(g);
  }
}

wireGoogleButtons('');
wireGoogleButtons('Reg', handleGoogleVerifiedForSignup);

byId('welcomeContinue').addEventListener('click', () => showScreen('screen-login'));
byId('loginBack').addEventListener('click', () => goBack('screen-welcome'));
byId('loginToRegister').addEventListener('click', () => showScreen('screen-register'));
byId('regToLogin').addEventListener('click', () => showScreen('screen-login'));

byId('loginSubmit').addEventListener('click', async () => {
  const veloId = readPin(byId('loginVeloId'));
  const info = ccInfo(byId('loginCc').value);
  const digits = cleanPhone(byId('loginPhone').value, info);
  if (veloId.length !== 5) { toast('Step 1: enter your 5-digit Velo ID'); return; }
  if (digits.length < info.min) { toast(`Step 2: enter your full phone number (${phoneLenText(info)} digits)`); return; }
  if (!auth.currentUser || !state.pendingGoogleUser) { toast('Step 3: verify your email with Continue With Google'); return; }
  const phone = info.c + ' ' + digits;

  setBtnLoading(byId('loginSubmit'), true);
  try {
    const g = state.pendingGoogleUser;
    const snap = await getDocs(query(collection(db, 'veloUsers'), where('veloId', '==', veloId), limit(1)));
    if (snap.empty) { toast('No Velo account found for that Velo ID.'); return; }
    const account = snap.docs[0];
    if (canonPhone(account.data().phone) !== canonPhone(phone)) { toast("That phone number doesn't match this Velo ID."); return; }
    if (g.uid !== account.id) { toast("That Google account doesn't match your Velo ID / phone number."); return; }

    state.me = Object.assign({ uid: g.uid }, account.data());
    requirePasswordGate('Enter your password to finish logging in.', () => enterApp());
  } catch (err) {
    if (err?.code !== 'auth/popup-closed-by-user' && err?.code !== 'auth/cancelled-popup-request') toast(friendlyAuthError(err));
  } finally {
    setBtnLoading(byId('loginSubmit'), false);
  }
});

byId('regSubmit').addEventListener('click', async () => {
  const g = state.pendingGoogleUser;
  const info = ccInfo(byId('regCc').value);
  const digits = cleanPhone(byId('regPhone').value, info);
  const first = byId('regFirst').value.trim();
  const last = byId('regLast').value.trim();
  const username = byId('regUsername').value.trim().replace(/^@/, '').toLowerCase();
  if (!g || !auth.currentUser) { toast('Verify with Google first, then fill in your details.'); return; }
  if (digits.length < info.min) { toast(`Enter your full phone number (${phoneLenText(info)} digits, no leading 0)`); return; }
  if (!first) { toast('Please enter your first name'); return; }
  if (username && !/^[a-z0-9._]{3,24}$/.test(username)) { toast('Usernames use 3–24 letters, numbers, . or _'); return; }
  const phone = info.c + ' ' + digits;
  setBtnLoading(byId('regSubmit'), true);
  try {
    const existing = await getDoc(doc(db, 'veloUsers', g.uid));
    if (existing.exists()) { toast('That Google account already has a Velo account — please log in.'); showScreen('screen-login'); return; }
    if (await findUserByPhone(phone)) { toast('That phone number is already registered with Velo.'); return; }
    if (username && await findUserByUsername(username)) { toast('That username is taken — try another.'); return; }
    const acc = await createProfileFromGoogle({ uid: g.uid, email: g.email, phone, first, last, username });
    byId('successVeloId').textContent = acc.veloId;
    byId('successName').textContent = acc.name;
    byId('successEmail').textContent = acc.email;
    showScreen('screen-success');
  } catch (err) {
    toast(friendlyAuthError(err));
  } finally {
    setBtnLoading(byId('regSubmit'), false);
  }
});

byId('successContinue').addEventListener('click', () => enterApp());


function renderChatSkeleton() {
  byId('chatListBody').innerHTML = Array.from({ length: 3 }).map(() => `
    <div class="skeleton-row">
      <div class="skel avatar"></div>
      <div style="flex:1;">
        <div class="skel line" style="width:55%;"></div>
        <div class="skel line" style="width:80%; height:10px; margin-bottom:0;"></div>
      </div>
    </div>`).join('');
}
/* =====================================================================
   Ban screen + "Report user" (writes veloBans / userReports for the admin panel)
   ===================================================================== */
const VX_SUPPORT_URL = 'https://ksvelosupport.vercel.app';
const VX_REPORT_REASONS = ['Harassment or bullying', 'Spam or scams', 'Inappropriate content', 'Pretending to be someone else', 'Other'];
let vxUnsubBan = null;
let vxBanTimer = null;

function vxEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function vxStyles() {
  if (document.getElementById('vxStyles')) return;
  const el = document.createElement('style');
  el.id = 'vxStyles';
  el.textContent = `
    .vx-layer{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:20px;background:rgba(3,6,15,.92);backdrop-filter:blur(6px);font-family:inherit;color:#eaf0ff}
    .vx-card{width:min(420px,100%);max-height:100%;overflow:auto;padding:24px;border-radius:22px;background:#0c1630;border:1px solid #243566;box-shadow:0 30px 80px rgba(0,0,0,.5)}
    .vx-card h2{margin:0 0 10px;font-size:1.25rem}
    .vx-card p{margin:8px 0;line-height:1.5;color:#b7c4e6;font-size:.95rem}
    .vx-card a{color:#6fb0ff}
    .vx-reason{padding:10px 12px;border-radius:12px;background:#16213f;color:#fff!important}
    .vx-card label{display:block;margin:14px 0 6px;font-weight:600;font-size:.9rem}
    .vx-card select,.vx-card textarea{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:12px;border:1px solid #2b3d70;background:#070d1f;color:#fff;font:inherit}
    .vx-card textarea{min-height:90px;resize:vertical}
    .vx-row{display:flex;gap:10px;margin-top:18px}
    .vx-row button{flex:1;padding:12px;border-radius:12px;border:1px solid #2b3d70;background:#16213f;color:#fff;font:inherit;font-weight:600;cursor:pointer}
    .vx-row button.vx-main{background:linear-gradient(135deg,#2f6df0,#1d4fd1);border-color:transparent}
    .vx-row button:disabled{opacity:.6;cursor:wait}
    .vx-warn{font-size:.82rem!important;color:#8fa0c9!important}
    .vx-err{min-height:1.2em;margin:10px 0 0!important;color:#ff8b8b!important;font-size:.88rem!important}
  `;
  document.head.appendChild(el);
}

/* ---------- Bans ---------- */
function vxBanActive(ban) {
  if (!ban || ban.active !== true) return false;
  const until = ban.until && typeof ban.until.toMillis === 'function' ? ban.until.toMillis() : null;
  return until === null || until > Date.now();
}

function hideBanScreen() {
  const el = document.getElementById('vxBan');
  if (el) el.remove();
}

function showBanScreen(ban) {
  vxStyles();
  let el = document.getElementById('vxBan');
  if (!el) {
    el = document.createElement('div');
    el.id = 'vxBan';
    el.className = 'vx-layer';
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'vxBanTitle');
    document.body.appendChild(el);
  }
  const until = ban.until && typeof ban.until.toDate === 'function'
    ? ban.until.toDate().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  el.innerHTML =
    '<div class="vx-card">' +
    '<h2 id="vxBanTitle">Your Velo account is banned</h2>' +
    '<p class="vx-reason">' + vxEsc(ban.reason || 'No reason was given.') + '</p>' +
    '<p>' + (until ? 'The ban ends on <strong>' + vxEsc(until) + '</strong>.' : 'This ban has no end date.') + '</p>' +
    '<p>If you think this is a mistake, contact <a href="' + VX_SUPPORT_URL + '" target="_blank" rel="noopener noreferrer">Velo support</a>.</p>' +
    '<div class="vx-row"><button type="button" id="vxBanOut">Log out</button></div></div>';
  el.querySelector('#vxBanOut').onclick = async () => {
    try { await logoutAccount(); } finally { stopBanWatch(); }
  };
}

function vxScheduleBanEnd(ban) {
  clearTimeout(vxBanTimer);
  const until = ban.until && typeof ban.until.toMillis === 'function' ? ban.until.toMillis() : null;
  if (until === null) return;
  /* setTimeout cannot wait longer than ~24 days, so check again if that is not enough. */
  vxBanTimer = setTimeout(() => {
    if (vxBanActive(ban)) vxScheduleBanEnd(ban); else hideBanScreen();
  }, Math.min(Math.max(until - Date.now(), 1000), 2147483000));
}

/* Called when the user enters the app: shows the ban screen at once if a ban is active
   and reacts live when an admin bans or unbans while the app is open. */
function startBanWatch() {
  stopBanWatch();
  const me = auth.currentUser;
  if (!me) return;
  vxUnsubBan = onSnapshot(doc(db, 'veloBans', me.uid), snap => {
    const ban = snap.exists() ? snap.data() : null;
    if (vxBanActive(ban)) { showBanScreen(ban); vxScheduleBanEnd(ban); }
    else { clearTimeout(vxBanTimer); hideBanScreen(); }
  }, () => { /* rules not published yet: do nothing */ });
}

/* Called on log out. */
function stopBanWatch() {
  if (vxUnsubBan) { vxUnsubBan(); vxUnsubBan = null; }
  clearTimeout(vxBanTimer);
  hideBanScreen();
}

/* ---------- Report user ---------- */
async function submitUserReport(target, reason, details) {
  const me = auth.currentUser;
  if (!me) throw new Error('Please log in first.');
  const reportedUid = String((target && (target.uid || target.id)) || '');
  if (!reportedUid || reportedUid === me.uid) throw new Error("You can't report this account.");
  if (!reason) throw new Error('Please choose a reason.');
  const report = {
    reporterUid: me.uid,
    reporterVeloId: String((state.me && state.me.veloId) || '').slice(0, 10),
    reporterName: String((state.me && state.me.name) || '').slice(0, 80),
    reportedUid,
    reportedVeloId: String(target.veloId || '').slice(0, 10),
    reportedName: String(target.name || '').slice(0, 80),
    reason: String(reason).slice(0, 80),
    status: 'open',
    createdAt: serverTimestamp()
  };
  const text = String(details || '').trim().slice(0, 1000);
  if (text) report.details = text;
  await addDoc(collection(db, 'userReports'), report);
}

function reportUser(target) {
  vxStyles();
  const old = document.getElementById('vxReport');
  if (old) old.remove();
  const el = document.createElement('div');
  el.id = 'vxReport';
  el.className = 'vx-layer';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-labelledby', 'vxReportTitle');
  el.innerHTML =
    '<form class="vx-card" novalidate>' +
    '<h2 id="vxReportTitle">Report ' + vxEsc((target && target.name) || 'this user') + '</h2>' +
    '<label for="vxReason">Why are you reporting them?</label>' +
    '<select id="vxReason"><option value="">Choose a reason…</option>' +
    VX_REPORT_REASONS.map(r => '<option>' + vxEsc(r) + '</option>').join('') + '</select>' +
    '<label for="vxDetails">More details (optional)</label>' +
    '<textarea id="vxDetails" maxlength="1000"></textarea>' +
    '<p class="vx-warn">Only report real problems. Reports without a real reason can lead to your own account being banned.</p>' +
    '<p class="vx-err" id="vxErr" role="alert"></p>' +
    '<div class="vx-row"><button type="button" id="vxCancel">Cancel</button><button type="submit" class="vx-main" id="vxSend">Send report</button></div>' +
    '</form>';
  document.body.appendChild(el);
  const onKey = e => { if (e.key === 'Escape') close(); };
  const close = () => { document.removeEventListener('keydown', onKey); el.remove(); };
  document.addEventListener('keydown', onKey);
  el.querySelector('#vxCancel').onclick = close;
  el.addEventListener('click', e => { if (e.target === el) close(); });
  el.querySelector('#vxReason').focus();
  el.querySelector('form').addEventListener('submit', async e => {
    e.preventDefault();
    const reason = el.querySelector('#vxReason').value;
    const showError = msg => { el.querySelector('#vxErr').textContent = msg; };   /* inline: the app's toast would sit under this overlay */
    showError('');
    if (!reason) { showError('Please choose a reason.'); return; }
    const send = el.querySelector('#vxSend');
    send.disabled = true;
    try {
      await submitUserReport(target, reason, el.querySelector('#vxDetails').value);
      close();
      toast('Report sent. Thank you.');
    } catch (err) {
      send.disabled = false;
      send.focus();
      showError(err && err.code === 'permission-denied' ? "Couldn't send the report. Please try again later." : (err && err.message) || "Couldn't send the report.");
    }
  });
}

function enterApp(opts = {}) {
  startBanWatch();
  ensureUserFields().catch(e => console.warn('profile fields', e));
  if (state.me && state.me.uid) {
    localStorage.setItem('velo:verified:' + state.me.uid, '1');
    Object.assign(contactNicknames, state.me.contactNames || {});
  }
  loadChannels();
  loadCallLog();
  renderAccountScreen();
  renderChatSkeleton();
  renderCallsList();
  renderStatusList();
  renderChannelsList();
  attachChatsListener(opts.onFirstLoad);
  startPresence();
  if (window.__bizEnter) window.__bizEnter();
  attachCallsListener();
  cleanupMyStatuses();
  setTimeout(checkScheduled, 2500);
  refreshPasswordUI();
  showScreen('screen-main');
  maybeShowOpenGate();
  pushLogin();
  setTimeout(fpResume, 700);
  setTimeout(pushMaybeAsk, 6000);
  setTimeout(bkMaybeAuto, 9000);
}

// ---------------------------------------------------------------------
// real-time chat list (+ "n out of N" progress for the splash screen)
// ---------------------------------------------------------------------
function maybeNotify(chat) {
  const lm = chat.lastMessage;
  if (!lm || !state.me || lm.from === state.me.uid || lm.imported) return;
  if (chat.muted || isBlocked(lm.from)) return;
  const other = chat.isGroup ? null : otherParticipant(chat);
  if (localStorage.getItem('velo:toggleMuteMessages') === '1' && other && !contactNicknames[other.id]) return;
  const viewing = !document.hidden && state.currentChatId === chat.id && byId('screen-chat').classList.contains('active');
  try { window.VeloSound && VeloSound.play('receive', { volume: viewing ? 0.55 : 1 }); } catch (e) { /* ignore */ }
  if (viewing) return;
  const name = chatDisplayName(chat);
  const text = lm.text || 'New message';
  if (document.hidden && !pushActive() && localStorage.getItem('velo:browserNotifs') === '1' && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(name, { body: text, icon: 'icon.png', tag: chat.id });
      n.onclick = () => { window.focus(); openChat(chat.id); n.close(); };
    } catch (e) {}
  } else if (!document.hidden) {
    toast(name + ': ' + (text.length > 60 ? text.slice(0, 60) + '…' : text));
  }
}
function markNoteDismissed(chat) {
  if (!chat || !chat.isNote || !state.me) return;
  localStorage.setItem('velo:noteDismissed:' + state.me.uid, '1');
  state.me.noteDismissed = true;
  updateDoc(doc(db, 'veloUsers', state.me.uid), { noteDismissed: true }).catch(() => {});
}
// every account gets a private "My Note" chat once; deleting it keeps it deleted
async function ensureMyNote() {
  const me = state.me;
  if (!me || me.noteDismissed || localStorage.getItem('velo:noteDismissed:' + me.uid) === '1') return;
  if (Object.values(chats).some(c => c.isNote)) return;
  const intro = 'Only you can see this chat — save notes, links and reminders here.';
  try {
    const ref = doc(db, 'chats', 'note_' + me.uid);
    await setDoc(ref, { participants: [me.uid], isGroup: true, isNote: true, name: 'My Note', createdAt: serverTimestamp(), lastMessage: { text: intro, ts: serverTimestamp(), from: me.uid }, unreadBy: {} });
    await addDoc(collection(db, 'chats', ref.id, 'messages'), { system: true, text: intro, ts: serverTimestamp() });
  } catch (err) { console.error('My Note:', err); }
}
function attachChatsListener(onFirstLoad) {
  if (unsubChats) unsubChats();
  let first = true;
  const q = query(collection(db, 'chats'), where('participants', 'array-contains', state.me.uid));
  unsubChats = onSnapshot(q, async (snap) => {
    const changes = snap.docChanges();
    const total = changes.length;
    let done = 0;
    if (first) splashProgress(0, total);
    const run = async (change) => {
      const chatId = change.doc.id;
      if (change.type === 'removed') {
        delete chats[chatId];
      } else {
        const data = change.doc.data();
        const existing = chats[chatId] || { messages: [], pinned: false, muted: !!(state.me.mutedChats || []).includes(chatId), archived: false };
        const prevTs = existing.lastMessage ? tsMillis(existing.lastMessage.ts) : 0;
        const deliveredChanged = JSON.stringify(existing.deliveredAt || {}) !== JSON.stringify(data.deliveredAt || {});
        chats[chatId] = Object.assign(existing, {
          id: chatId, participants: data.participants || [], isGroup: !!data.isGroup, name: data.name || null,
          lastMessage: data.lastMessage || null, unreadBy: data.unreadBy || {}, disappearMs: data.disappearMs || 0, isNote: !!data.isNote,
          deliveredAt: data.deliveredAt || {},
        });
        if (!data.isGroup) {
          const otherUid = (data.participants || []).find(p => p !== state.me.uid);
          if (otherUid && !contacts[otherUid]) {
            try { let p = null; try { p = await getDocFromCache(doc(db, 'veloUsers', otherUid)); } catch (e2) { p = null; } if (!p || !p.exists()) p = await getDoc(doc(db, 'veloUsers', otherUid)); if (p.exists()) contacts[otherUid] = Object.assign({ id: otherUid }, p.data()); } catch (e) {}
          }
          if (otherUid) watchContact(otherUid);
        }
        if (!chats[chatId]._preloaded) await preloadMessages(chatId);   // so the chat opens with its messages already there
        markDelivered(chatId, data);
        if (!first && change.type === 'modified' && data.lastMessage && data.lastMessage.ts && tsMillis(data.lastMessage.ts) > prevTs) maybeNotify(chats[chatId]);
        /* a customer wrote to this business: lets Automations (welcome / away message) answer */
        if (!first && data.lastMessage && data.lastMessage.ts && tsMillis(data.lastMessage.ts) > prevTs && window.KVB && window.KVB.onIncoming) { try { window.KVB.onIncoming(chats[chatId]); } catch (e) { console.warn('auto-reply', e); } }
        if (state.currentChatId === chatId) { refreshChatHeader(chatId); if (deliveredChanged) renderThread(); }
      }
      done++;
      if (first) splashProgress(done, total);
    };
    const queue = changes.slice();
    await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => { while (queue.length) await run(queue.shift()); }));
    renderChatList(byId('chatSearch').value);
    contactsReady = true;
    renderCallsList();                                   // contacts are in now, so the Calls tab is ready before the splash goes away
    if (window.KVB && window.KVB.onChatsLoaded) window.KVB.onChatsLoaded();
    if (first) { first = false; renderStatusList().catch(() => {}); if (onFirstLoad) onFirstLoad(); ensureMyNote(); setTimeout(() => { try { if (window.veloIncoming) window.veloIncoming(); } catch (e) { /* ignore */ } }, 400); }
  }, (err) => { console.error(err); toast('Lost connection to your chats — retrying…'); contactsReady = true; renderCallsList(); if (first) { first = false; if (onFirstLoad) onFirstLoad(); } });
}
function lastMessage(chat) {
  if (!chat.lastMessage) return null;
  return { text: chat.lastMessage.text, ts: tsMillis(chat.lastMessage.ts), from: chat.lastMessage.from };
}
function unreadCount(chat) { return (chat.unreadBy && state.me) ? (chat.unreadBy[state.me.uid] || 0) : 0; }

let chatFilter = 'all';
function renderChatList(filter = '') {
  const q = filter.trim().toLowerCase();
  const rows = Object.values(chats)
    .filter(chat => !chat.archived)
    .filter(chat => chatFilter === 'all' || (chatFilter === 'unread' ? unreadCount(chat) > 0 : !!chat.isGroup))
    .filter(chat => !q || chatDisplayName(chat).toLowerCase().includes(q))
    .sort((a, b) => {
      if (!!b.pinned !== !!a.pinned) return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      return (lastMessage(b)?.ts || 0) - (lastMessage(a)?.ts || 0);
    });

  if (!rows.length && chatFilter !== 'all') {
    byId('chatListBody').innerHTML = `<div class="empty-state"><h3>${chatFilter === 'unread' ? 'No unread chats' : 'No groups yet'}</h3><div>${chatFilter === 'unread' ? "You're all caught up." : 'Groups you join will show up here.'}</div></div>`;
    return;
  }
  if (!rows.length) {
    byId('chatListBody').innerHTML = `
      <div class="empty-state">
        <span class="ic"><svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg></span>
        <h3>No chats yet</h3>
        <div>Add a friend by Velo ID, phone number or user name.</div>
        <button class="btn btn-primary btn-sm" id="emptyAddBtn" style="margin-top:14px;">Add Contact</button>
      </div>`;
    return;
  }
  byId('chatListBody').innerHTML = rows.map(chat => {
    const name = chatDisplayName(chat);
    const lm = lastMessage(chat);
    const unread = unreadCount(chat);
    const icons = `${chat.pinned ? '<svg class="pin-ic" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 17v5M8 3h8l-1 6 3 3v2H6v-2l3-3-1-6Z"/></svg>' : ''}${chat.muted ? '<svg class="mute-ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M23 9l-6 6M17 9l6 6"/></svg>' : ''}`;
    return `
      <button class="chat-row ${chat.pinned ? 'pinned' : ''}" data-chat="${chat.id}">
        ${avatarHTML(chat.id, name, 'av-sm')}
        <div class="mid">
          <div class="top-line">
            <span class="name">${escapeHTML(name)}</span>
            <span class="row-icons">${icons}<span class="time ${unread && !chat.muted ? 'unread' : ''}">${lm ? timeLabel(lm.ts) : ''}</span></span>
          </div>
          <div class="bottom-line">
            <span class="msg">${(draftOf(chat.id) && !(state.currentChatId === chat.id && byId('screen-chat').classList.contains('active'))) ? '<span class="draft-tag">Draft:</span> ' + escapeHTML(draftOf(chat.id).replace(/\s+/g, ' ')) : (lm ? escapeHTML(lm.from === state.me.uid ? 'You: ' + lm.text : lm.text) : 'Say hi 👋')}</span>
            ${unread ? `<span class="badge" style="${chat.muted ? 'background:var(--text-3)' : ''}">${unread}</span>` : ''}
          </div>
        </div>
      </button>`;
  }).join('');
  $$('#chatListBody [data-chat]').forEach(btn => {
    bindLongPress(btn, () => openChatActionSheet(btn.dataset.chat), (e) => chatRowTap(e, btn.dataset.chat));
  });
}
byId('chatSearch').addEventListener('input', (e) => renderChatList(e.target.value));
$$('#chatFilters .fchip').forEach(b => b.addEventListener('click', () => {
  chatFilter = b.dataset.f;
  $$('#chatFilters .fchip').forEach(x => x.classList.toggle('active', x === b));
  renderChatList(byId('chatSearch').value);
}));
byId('fabNewChat').addEventListener('click', () => openAddContact());
$$('.nav-btn[data-tab]').forEach(btn => btn.addEventListener('click', () => showScreen(btn.dataset.tab)));

// ---------------------------------------------------------------------
// per-chat action sheet: pin / mute / archive / delete (local prefs,
// except delete which removes the shared Firestore chat doc for everyone)
// ---------------------------------------------------------------------
function openChatActionSheet(chatId) {
  state.longPressChatId = chatId;
  const chat = chats[chatId];
  byId('chatActionSheetTitle').textContent = chatDisplayName(chat);
  byId('actPinLabel').textContent = chat.pinned ? 'Unpin chat' : 'Pin chat';
  byId('actMuteLabel').textContent = chat.muted ? 'Unmute chat' : 'Mute chat';
  byId('actArchiveLabel').textContent = chat.archived ? 'Unarchive' : 'Archive';
  openSheetById('chatActionSheet');
}
byId('actPin').addEventListener('click', () => {
  const chat = chats[state.longPressChatId]; if (!chat) return; chat.pinned = !chat.pinned;
  closeOpenSheet(); renderChatList(); toast(chat.pinned ? 'Chat pinned' : 'Chat unpinned');
});
byId('actMute').addEventListener('click', () => {
  const chat = chats[state.longPressChatId]; if (!chat) return; chat.muted = !chat.muted; syncMuted(chat);
  closeOpenSheet(); renderChatList(); toast(chat.muted ? 'Notifications muted' : 'Notifications unmuted');
});
byId('actArchive').addEventListener('click', () => {
  const chat = chats[state.longPressChatId]; if (!chat) return; chat.archived = !chat.archived;
  closeOpenSheet(); renderChatList(); renderArchivedList();
  toast(chat.archived ? 'Chat archived' : 'Chat unarchived');
});
byId('actDeleteChat').addEventListener('click', () => {
  const id = state.longPressChatId;
  const name = chatDisplayName(chats[id]);
  closeOpenSheet();
  confirmAction(chats[id] && chats[id].isNote ? 'Delete My Note?' : 'Delete this chat?', chats[id] && chats[id].isNote ? 'Your saved notes will be removed. You can still start a new note by creating a group.' : `This deletes your conversation with ${name} for both of you.`, async () => {
    try { markNoteDismissed(chats[id]); await deleteDoc(doc(db, 'chats', id)); delete chats[id]; if (state.currentChatId === id) { state.currentChatId = null; if (isDesktop()) showScreen('screen-empty'); } renderChatList(); renderArchivedList(); toast('Chat deleted'); }
    catch (err) { console.error(err); toast('Could not delete — check your connection.'); }
  });
});

function renderArchivedList() {
  const rows = Object.values(chats).filter(c => c.archived);
  const body = byId('archivedListBody');
  if (!body) return;
  if (!rows.length) { body.innerHTML = `<div class="empty-state"><div class="ic"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><rect x="1" y="3" width="22" height="5" rx="1"/><path d="M10 12h4"/></svg></div><h3>No archived chats</h3><div>Chats you archive from the list will show up here.</div></div>`; return; }
  body.innerHTML = rows.map(chat => {
    const name = chatDisplayName(chat);
    const lm = lastMessage(chat);
    return `
      <button class="chat-row" data-chat="${chat.id}">
        ${avatarHTML(chat.id, name, 'av-sm')}
        <div class="mid">
          <div class="top-line"><span class="name">${escapeHTML(name)}</span><span class="time">${lm ? timeLabel(lm.ts) : ''}</span></div>
          <div class="bottom-line"><span class="msg">${lm ? escapeHTML(lm.text) : ''}</span></div>
        </div>
      </button>`;
  }).join('');
  $$('#archivedListBody [data-chat]').forEach(btn => {
    bindLongPress(btn, () => openChatActionSheet(btn.dataset.chat), (e) => chatRowTap(e, btn.dataset.chat));
  });
}
byId('archivedBack').addEventListener('click', () => goBack('screen-main'));

// ---------------------------------------------------------------------
// starred messages (local-only — see file header)
// ---------------------------------------------------------------------
function renderStarredList() {
  const body = byId('starredListBody');
  if (!body) return;
  const rows = [];
  Object.values(chats).forEach(chat => {
    chat.messages.filter(m => m.starred).forEach(m => rows.push({ chatId: chat.id, msg: m }));
  });
  rows.sort((a, b) => b.msg.ts - a.msg.ts);
  if (!rows.length) { body.innerHTML = `<div class="empty-state"><div class="ic"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m12 2 2.9 6.6L22 9.3l-5 4.8 1.3 7-6.3-3.6L5.7 21l1.3-7-5-4.8 7.1-.7Z"/></svg></div><h3>No starred messages</h3><div>Long-press any message to star it.</div></div>`; return; }
  body.innerHTML = rows.map(r => {
    const name = chatDisplayName(chats[r.chatId]);
    return `
      <button class="starred-row" data-chat="${r.chatId}">
        <div class="tx">
          <div class="chatnm">${escapeHTML(name)}</div>
          <div class="snip"><span class="who">${r.msg.from === state.me.uid ? 'You: ' : ''}</span>${escapeHTML(previewText(r.msg))}</div>
        </div>
      </button>`;
  }).join('');
  $$('#starredListBody [data-chat]').forEach(b => b.addEventListener('click', () => openChat(b.dataset.chat)));
}
byId('starredBack').addEventListener('click', () => goBack('screen-main'));

// ---------------------------------------------------------------------
// calls / status tabs — local-only for now (see file header)
// ---------------------------------------------------------------------
/* The name shown for someone in the Calls list: the name YOU saved for your friend first, then their own
   Velo name, then the name remembered with the call itself (so the list can draw before contacts load). */
function callPeerName(call) {
  const c = contacts[call.contactId];
  return contactNicknames[call.contactId] || (c && c.name) || call.name || '';
}
function renderCallsList() {
  const body = byId('callsListBody');
  let remembered = false;
  const rows = callLog.map(call => {
    const id = call.contactId, c = contacts[id];
    if (c && c.name && call.name !== c.name) { call.name = c.name; remembered = true; }   // keep their name with the call
    const name = callPeerName(call);
    if (!id || !name) return '';
    const type = call.type === 'outgoing' || call.type === 'missed' ? call.type : 'incoming';
    return `
      <div class="call-row" data-call="${escapeHTML(id)}">
        ${avatarHTML(id, name, 'av-sm')}
        <div class="tx">
          <div class="nm">${escapeHTML(name)}</div>
          <div class="meta ${type === 'missed' ? 'missed' : ''}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${type === 'outgoing' ? '<path d="M7 17 17 7M9 7h8v8"/>' : type === 'missed' ? '<path d="M17 7 7 17M9 17H7v-2"/>' : '<path d="M17 7 7 17M15 17h2v-2"/>'}</svg>
            ${type[0].toUpperCase() + type.slice(1)}${call.kind === 'video' ? ' video' : ''} · ${timeLabel(call.ts)}
          </div>
        </div>
        <span class="ic-call" data-callbtn="${escapeHTML(id)}"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.7a2 2 0 0 1-.5 2.1L8 9.7a16 16 0 0 0 6 6l1.2-1.2a2 2 0 0 1 2.1-.5c.9.3 1.8.5 2.7.6a2 2 0 0 1 1.7 2Z"/></svg></span>
      </div>`;
  }).filter(Boolean);
  body.innerHTML = rows.length ? rows.join('') : (callLog.length && !contactsReady ? '' : `<div class="empty-state"><h3>No calls yet</h3></div>`);
  $$('#callsListBody [data-callbtn]').forEach(el => el.addEventListener('click', () => startCall(el.dataset.callbtn)));
  if (remembered) { try { localStorage.setItem(callLogKey(), JSON.stringify(callLog)); } catch (e) {} }
}

let storyTimer = null;
const STATUS_EXPIRY_MS = 2 * 24 * 60 * 60 * 1000;   // statuses disappear after 2 days
const STATUS_SECONDS = 4;                            // every status plays for 4 seconds, then moves on / closes
const MAX_VIDEO_STATUS_SEC = STATUS_SECONDS;
const MAX_VIDEO_BYTES = 700 * 1024; // leaves headroom under Firestore's 1MiB/doc cap once base64-encoded (~33% larger)
async function fetchLatestStatus(uid) {
  const snap = await getDocs(query(collection(db, 'statuses', uid, 'items'), orderBy('createdAt', 'desc'), limit(1)));
  if (snap.empty) return null;
  const d = snap.docs[0];
  const data = d.data();
  if (Date.now() - tsMillis(data.createdAt) > STATUS_EXPIRY_MS) return null;
  return Object.assign({ id: d.id }, data);
}
async function loadBitmap(file) {
  if (window.createImageBitmap) { try { return await createImageBitmap(file); } catch (e) { /* fall through to <img> decoding */ } }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('decode')); im.src = url; });
  } finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
}
async function compressImageToDataURL(file, maxDim = 900, quality = 0.72) {
  const bitmap = await loadBitmap(file);
  let width = bitmap.width || bitmap.naturalWidth, height = bitmap.height || bitmap.naturalHeight;
  if (!width || !height) throw new Error('decode');
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    width = Math.round(width * scale); height = Math.round(height * scale);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', quality);
}
function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}
function videoDuration(file) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => { URL.revokeObjectURL(v.src); resolve(v.duration || 0); };
    v.onerror = () => resolve(0);
    v.src = URL.createObjectURL(file);
  });
}
function statusErrorMessage(err) {
  const code = (err && err.code) || '';
  if (code === 'permission-denied') return 'Firebase is blocking statuses — publish the latest firestore.rules (Firestore → Rules → Publish), then try again.';
  if (code === 'unavailable' || code === 'deadline-exceeded' || code === 'unauthenticated') return code === 'unauthenticated' ? 'You were signed out — log in again and retry.' : 'No connection — check your internet and try again.';
  if (code === 'invalid-argument' || code === 'resource-exhausted') return 'That file is too big to post — try a smaller photo or a shorter clip.';
  if (err && err.message === 'decode') return "Couldn't read that file — try a JPG or PNG photo.";
  return 'Could not post that status' + (code ? ' (' + code + ')' : '') + ' — try again.';
}
async function postStatus(file, caption = '') {
  const isVideo = file.type.startsWith('video/');
  try {
    let dataUrl, durationSec, kind;
    if (isVideo) {
      if (file.size > MAX_VIDEO_BYTES) {
        toast(`That video's too large — keep clips under about ${Math.round(MAX_VIDEO_BYTES / 1024)}KB. Try shorter or lower-res.`);
        return false;
      }
      const dur = await videoDuration(file);
      durationSec = Math.max(1, Math.min(MAX_VIDEO_STATUS_SEC, dur || MAX_VIDEO_STATUS_SEC));
      dataUrl = await fileToDataURL(file);
      kind = 'video';
    } else {
      dataUrl = await compressImageToDataURL(file, 960, 0.7);
      if (dataUrl.length > 850 * 1024) dataUrl = await compressImageToDataURL(file, 720, 0.55);   // second, smaller pass
      if (dataUrl.length > 900 * 1024) { toast('That image is still too large after compression — try a smaller photo.'); return false; }
      durationSec = STATUS_SECONDS;
      kind = 'image';
    }
    const item = { kind, dataUrl, durationSec, createdAt: serverTimestamp(), reactions: {} };
    if (caption) item.caption = caption;
    await addDoc(collection(db, 'statuses', state.me.uid, 'items'), item);
    toast('Status posted');
    renderStatusList();
    return true;
  } catch (err) {
    console.error(err);
    toast(statusErrorMessage(err));
    return false;
  }
}
// pick -> preview + optional title -> post
let scFile = null, scUrl = null;
function openStatusCompose(file) {
  if (!/^(image|video)\//.test(file.type)) { toast('Please choose a photo or a video'); return; }
  scFile = file;
  if (scUrl) URL.revokeObjectURL(scUrl);
  scUrl = URL.createObjectURL(file);
  byId('scPreview').innerHTML = file.type.startsWith('video/') ? `<video src="${scUrl}" muted playsinline controls></video>` : `<img src="${scUrl}" alt="">`;
  byId('scCaption').value = '';
  byId('scCount').textContent = '0/80';
  showModal('statusComposeModal');
}
function closeStatusCompose() { hideModal('statusComposeModal'); if (scUrl) { URL.revokeObjectURL(scUrl); scUrl = null; } scFile = null; byId('scPreview').innerHTML = ''; }
byId('scCaption').addEventListener('input', (e) => { byId('scCount').textContent = e.target.value.length + '/80'; });
byId('scCaption').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('scPost').click(); });
byId('scCancel').addEventListener('click', closeStatusCompose);
byId('scPost').addEventListener('click', async () => {
  if (!scFile) return;
  setBtnLoading(byId('scPost'), true);
  const ok = await postStatus(scFile, byId('scCaption').value.trim());
  setBtnLoading(byId('scPost'), false);
  if (ok) closeStatusCompose();
});
byId('statusFileInput').addEventListener('change', () => {
  const file = byId('statusFileInput').files[0];
  byId('statusFileInput').value = '';
  if (file) openStatusCompose(file);
});
byId('openStatusCam').addEventListener('click', () => byId('statusFileInput').click());

async function renderStatusList() {
  if (!state.me) return;
  const myLatest = await fetchLatestStatus(state.me.uid);
  const contactList = Object.values(contacts).slice(0, 12);
  const results = await Promise.all(contactList.map(async c => ({ contact: c, latest: await fetchLatestStatus(c.id) })));
  const others = results.filter(r => r.latest);
  const recentHTML = others.length ? `
    <div class="section-label">Recent updates</div>
    ${others.map(o => `
      <div class="status-row" data-story="${o.contact.id}">
        <div class="status-ring"><div class="inner">${avatarHTML(o.contact.id, o.contact.name, 'av-sm')}</div></div>
        <div class="tx"><div class="nm">${escapeHTML(contactNicknames[o.contact.id] || o.contact.name)}</div><div class="meta muted">${timeLabel(o.latest.createdAt)}</div></div>
      </div>`).join('')}
  ` : `<div class="muted" style="text-align:center; padding:24px 0;">Add contacts by Velo ID to see their status updates here.</div>`;
  byId('statusListBody').innerHTML = `
    <div class="status-row" id="myStatusRow">
      <div class="status-ring ${myLatest ? '' : 'seen'}"><div class="inner">${avatarHTML('me', state.me?.name || 'Me', 'av-sm')}</div></div>
      <div class="tx"><div class="nm">My Status</div><div class="meta muted">${myLatest ? 'Tap to view · tap camera to add another' : 'Tap to add a status update'}</div></div>
    </div>
    ${recentHTML}
  `;
  byId('myStatusRow').addEventListener('click', () => {
    if (myLatest) openStoryViewer(state.me.uid, true);
    else byId('statusFileInput').click();
  });
  $$('#statusListBody [data-story]').forEach(row => row.addEventListener('click', () => openStoryViewer(row.dataset.story, false)));
}

let storyItems = [];
let storyIdx = 0;
let storyOwnerUid = null;
let storyIsMine = false;
async function openStoryViewer(uid, isMine) {
  let snap;
  try { snap = await getDocs(query(collection(db, 'statuses', uid, 'items'), orderBy('createdAt', 'asc'))); }
  catch (err) { toast('Could not load that status'); return; }
  const now = Date.now();
  storyItems = snap.docs.map(d => Object.assign({ id: d.id }, d.data())).filter(it => now - tsMillis(it.createdAt) < STATUS_EXPIRY_MS);
  if (isMine) snap.docs.forEach(d => { if (now - tsMillis(d.data().createdAt) >= STATUS_EXPIRY_MS) deleteDoc(d.ref).catch(() => {}); });
  if (!storyItems.length) { toast('No active status'); return; }
  storyOwnerUid = uid;
  storyIsMine = isMine;
  storyIdx = 0;
  byId('storyDeleteBtn').classList.toggle('hidden', !isMine);
  byId('storyReactBtn').classList.toggle('hidden', isMine);
  byId('storyViewer').classList.remove('hidden');
  playStorySlide();
}
function refreshReactUI(item) {
  const mine = !!(item.reactions && item.reactions[state.me?.uid]);
  byId('storyReactBtn').classList.toggle('reacted', mine);
  const count = item.reactions ? Object.keys(item.reactions).length : 0;
  byId('storyReactCount').textContent = count ? String(count) : '';
}
let storyRemaining = 0, storyStartedAt = 0, storyPaused = false, storySwallow = false, storyHoldTimer = null, storyHeld = false;
function storyVideoEl() { return byId('storyBody').querySelector('video'); }
function playStorySlide() {
  clearTimeout(storyTimer);
  storyPaused = false; byId('storyViewer').classList.remove('paused');
  const item = storyItems[storyIdx];
  if (!item) { closeStoryViewer(); return; }
  const person = storyIsMine ? state.me : contacts[storyOwnerUid];
  setAvatar(byId('storyAvatar'), storyOwnerUid, person?.name || 'Me', 'av-sm');
  byId('storyName').textContent = storyIsMine ? 'My Status' : (contactNicknames[storyOwnerUid] || person?.name || 'Unknown');
  byId('storyTime').textContent = timeLabel(item.createdAt);
  byId('storyBody').innerHTML =
    (item.kind === 'video' ? `<video src="${safeMediaSrc(item.dataUrl, 'video')}" autoplay muted playsinline></video>` : `<img src="${safeMediaSrc(item.dataUrl, 'image')}" alt="">`)
    + '<div class="cap" id="storyCap"></div>';
  byId('storyCap').textContent = item.caption || '';
  byId('storyProgress').innerHTML = storyItems.map((s, i) =>
    `<div class="seg ${i < storyIdx ? 'done' : i === storyIdx ? 'active' : ''}"><i></i></div>`).join('');
  const activeI = $('#storyProgress .seg.active i');
  const durationMs = STATUS_SECONDS * 1000;
  if (activeI) requestAnimationFrame(() => { activeI.style.transitionDuration = durationMs + 'ms'; activeI.style.width = '100%'; });
  refreshReactUI(item);
  storyRemaining = durationMs; storyStartedAt = Date.now();
  storyTimer = setTimeout(nextStorySlide, durationMs);
}
function pauseStory() {
  if (storyPaused || byId('storyViewer').classList.contains('hidden')) return;
  storyPaused = true; clearTimeout(storyTimer);
  storyRemaining = Math.max(60, storyRemaining - (Date.now() - storyStartedAt));
  const i = $('#storyProgress .seg.active i');
  if (i) { const w = i.getBoundingClientRect().width, tw = i.parentElement.getBoundingClientRect().width || 1; i.style.transitionDuration = '0ms'; i.style.width = (w / tw * 100) + '%'; }
  const v = storyVideoEl(); if (v) v.pause();
  byId('storyViewer').classList.add('paused');
}
function resumeStory() {
  if (!storyPaused) return;
  storyPaused = false;
  const i = $('#storyProgress .seg.active i');
  if (i) requestAnimationFrame(() => { i.style.transitionDuration = storyRemaining + 'ms'; i.style.width = '100%'; });
  const v = storyVideoEl(); if (v) v.play().catch(() => {});
  storyStartedAt = Date.now();
  storyTimer = setTimeout(nextStorySlide, storyRemaining);
  byId('storyViewer').classList.remove('paused');
}
function nextStorySlide() {
  if (storyIdx < storyItems.length - 1) { storyIdx++; playStorySlide(); }
  else closeStoryViewer();
}
function prevStorySlide() {
  if (storyIdx > 0) { storyIdx--; playStorySlide(); }
  else playStorySlide();
}
function closeStoryViewer() { clearTimeout(storyTimer); clearTimeout(storyHoldTimer); storyPaused = false; byId('storyViewer').classList.remove('paused'); byId('storyViewer').classList.add('hidden'); renderStatusList(); }
byId('storyTapNext').addEventListener('click', () => { if (storySwallow) return; nextStorySlide(); });
byId('storyTapPrev').addEventListener('click', () => { if (storySwallow) return; prevStorySlide(); });
(function bindStoryHold() {
  const sv = byId('storyViewer');
  sv.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    clearTimeout(storyHoldTimer); storyHeld = false;
    storyHoldTimer = setTimeout(() => { storyHeld = true; pauseStory(); }, 160);
  });
  const end = () => {
    clearTimeout(storyHoldTimer);
    if (storyHeld) { storyHeld = false; storySwallow = true; setTimeout(() => { storySwallow = false; }, 80); resumeStory(); }
  };
  sv.addEventListener('pointerup', end); sv.addEventListener('pointercancel', end); sv.addEventListener('pointerleave', end);
  sv.addEventListener('contextmenu', (e) => e.preventDefault());
})();
byId('closeStory').addEventListener('click', closeStoryViewer);
byId('storyReactBtn').addEventListener('click', async () => {
  const item = storyItems[storyIdx];
  if (!item || storyIsMine) return;
  const mine = !!(item.reactions && item.reactions[state.me.uid]);
  const ref = doc(db, 'statuses', storyOwnerUid, 'items', item.id);
  try {
    if (mine) {
      delete item.reactions[state.me.uid];
      await updateDoc(ref, { [`reactions.${state.me.uid}`]: deleteField() });
    } else {
      item.reactions = item.reactions || {};
      item.reactions[state.me.uid] = true;
      await updateDoc(ref, { [`reactions.${state.me.uid}`]: true });
    }
    refreshReactUI(item);
  } catch (err) { toast('Could not react right now'); }
});
byId('storyDeleteBtn').addEventListener('click', () => {
  const item = storyItems[storyIdx];
  if (!item) return;
  confirmAction('Delete this status?', 'This removes it for everyone.', async () => {
    await deleteDoc(doc(db, 'statuses', state.me.uid, 'items', item.id));
    storyItems.splice(storyIdx, 1);
    if (!storyItems.length) closeStoryViewer();
    else { if (storyIdx >= storyItems.length) storyIdx = storyItems.length - 1; playStorySlide(); }
  }, 'Delete');
});

// ---------------------------------------------------------------------
// CALLS — LiveKit carries the audio/video, Firestore (calls/{id}) does the ringing.
// Needs the velo-api /api/livekit-token function + LIVEKIT_API_KEY / LIVEKIT_API_SECRET / LIVEKIT_API_URL on the server (see SETUP.md).
// ---------------------------------------------------------------------
const LK_SRC = 'https://cdn.jsdelivr.net/npm/livekit-client@2/dist/livekit-client.umd.min.js';
let lkPromise = null, unsubCalls = null;
function loadLiveKit() {
  if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
  if (lkPromise) return lkPromise;
  lkPromise = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = LK_SRC; s.async = true;
    s.onload = () => (window.LivekitClient ? res(window.LivekitClient) : rej(new Error('lk')));
    s.onerror = () => { lkPromise = null; rej(new Error('load')); };
    document.head.appendChild(s);
  });
  return lkPromise;
}
const callSt = { id: null, peerId: null, kind: 'voice', role: null, room: null, unsub: null, startedAt: 0, timer: null, ring: null, ringTimeout: null, connected: false, muted: false, camOn: false, ended: false, accepted: false, chatId: null };
const CALL_DONE = ['ended', 'declined', 'missed', 'busy', 'cancelled'];
const callLogKey = () => 'velo:calls:' + (state.me ? state.me.uid : '');
function loadCallLog() {
  callLog.length = 0;
  try { callLog.push(...JSON.parse(localStorage.getItem(callLogKey()) || '[]')); } catch (e) {}
}
function addCallLog(entry) {
  callLog.unshift(entry); if (callLog.length > 60) callLog.length = 60;
  try { localStorage.setItem(callLogKey(), JSON.stringify(callLog)); } catch (e) {}
  renderCallsList();
}
function ringStart(kind) {
  ringStop();
  try { if (kind === 'in' && window.VeloAndroid && callSt.id && window.VeloAndroid.isCallRinging(String(callSt.id))) return; } catch (e) { /* ignore */ }   // the notification is already ringing
  try { if (window.VeloSound && VeloSound.ring(kind)) return; } catch (e) { /* ignore */ }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx(), gain = ctx.createGain();
    gain.gain.value = 0.06; gain.connect(ctx.destination);
    const beep = () => { const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = kind === 'in' ? 880 : 440; o.connect(gain); o.start(); o.stop(ctx.currentTime + 0.35); };
    beep();
    const iv = setInterval(() => { beep(); if (kind === 'in' && navigator.vibrate) navigator.vibrate([300, 150, 300]); }, 1800);
    callSt.ring = { ctx, iv };
  } catch (e) {}
}
function ringStop() { try { window.VeloSound && VeloSound.stopRing(); } catch (e) { /* ignore */ } if (callSt.ring) { clearInterval(callSt.ring.iv); try { callSt.ring.ctx.close(); } catch (e) {} callSt.ring = null; } }
function paintCallPeer(peer) {
  const nm = contactNicknames[peer.id] || peer.name || 'Unknown';
  setAvatar(byId('callAvatar'), peer.id, peer.name || 'Unknown', 'av-lg');
  byId('callName').textContent = nm;
  byId('callNameSmall').textContent = nm;
}
function setCallUI(mode) {
  byId('callScreen').classList.remove('hidden');
  byId('callScreen').dataset.mode = mode; byId('callScreen').dataset.kind = callSt.kind;
  byId('callEndBtn').setAttribute('data-label', mode === 'incoming' ? 'Decline' : 'End');
  byId('callAcceptBtn').classList.toggle('hidden', mode !== 'incoming');
  byId('callMuteBtn').classList.toggle('hidden', mode === 'incoming');
  byId('callCamBtn').classList.toggle('hidden', mode === 'incoming');
  byId('callStatus').textContent = { outgoing: 'Calling', incoming: 'Incoming ' + callSt.kind + ' call', connecting: 'Connecting', live: callSt.kind === 'video' ? 'Video call' : 'Voice call' }[mode];
  byId('callTimer').classList.toggle('hidden', mode !== 'live');
  byId('callMuteBtn').classList.toggle('active', callSt.muted);
  byId('callCamBtn').classList.toggle('active', callSt.camOn);
}
const VELO_NO_POSTER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
function veloQuietVideo(v) {
  // the phone's WebView draws a big grey "play" circle on a video that has no picture yet: give it an empty poster and no controls
  try { v.setAttribute('poster', VELO_NO_POSTER); v.controls = false; v.removeAttribute('controls'); v.disablePictureInPicture = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', ''); v.style.background = 'transparent'; } catch (e) { /* ignore */ }
}
function veloRemoteCamMuted() {
  try {
    const vt = callSt.remoteVideoTrack; if (vt && vt.isMuted) return true;
    const room = callSt.room;
    if (room && room.remoteParticipants) {
      for (const p of room.remoteParticipants.values()) {
        const pubs = p.trackPublications || p.tracks; if (!pubs) continue;
        for (const pub of pubs.values()) { if (pub.kind === 'video' && pub.isMuted) return true; }
      }
    }
  } catch (e) { /* ignore */ }
  return false;
}
function veloCamOffBadge() {
  if (document.getElementById('callCamOff')) return;
  const c = document.getElementById('callCenter'); if (!c) return;
  const b = document.createElement('div'); b.id = 'callCamOff'; b.className = 'call-camoff';
  b.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.66 6H14a2 2 0 0 1 2 2v2.5l5.25-3.06A.5.5 0 0 1 22 7.87v8.2"/><path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/><path d="m2 2 20 20"/></svg><span>Camera off</span>';
  c.appendChild(b);
}
function updateCallLayout() {
  const rem = byId('callRemote');
  const haveVideo = !!rem.querySelector('video');
  const camOff = haveVideo && veloRemoteCamMuted();       // the friend turned the camera off
  const hasRemote = haveVideo && !camOff;                 // pictures are really coming in
  veloCamOffBadge();
  rem.querySelectorAll('video').forEach(veloQuietVideo);
  rem.classList.toggle('hidden', !haveVideo);             // only covered (not hidden) while the camera is off, so the video resumes by itself
  byId('callScreen').classList.toggle('has-video', hasRemote);
  byId('callScreen').classList.toggle('peer-cam-off', camOff);
  byId('callNameLine').classList.toggle('hidden', !(hasRemote && callSt.connected));
  byId('callLocal').classList.toggle('hidden', !callSt.camOn);
  veloQuietVideo(byId('callLocal'));
}
function markLive() {
  if (callSt.connected || callSt.ended) return;
  callSt.connected = true;
  ringStop(); clearTimeout(callSt.ringTimeout);
  try { window.VeloSound && VeloSound.play('call_connect'); } catch (e) { /* ignore */ }
  callSt.startedAt = Date.now();
  setCallUI('live');
  const tick = () => { const t = fmtDur((Date.now() - callSt.startedAt) / 1000); byId('callTimer').textContent = t; byId('callTimerSmall').textContent = t; };
  tick(); callSt.timer = setInterval(tick, 1000);
  updateCallLayout();
}
function attachRemote(track) {
  if (track.kind === 'audio') {
    const el = track.attach(); byId('callAudio').appendChild(el);
    if (callSt.room && callSt.room.startAudio) callSt.room.startAudio().catch(() => {});
  } else if (track.kind === 'video') {
    const el = track.attach(); el.playsInline = true; veloQuietVideo(el);
    callSt.remoteVideoTrack = track;
    try { if (!track.__veloMuteWatch) { track.__veloMuteWatch = true; track.on('muted', () => updateCallLayout()); track.on('unmuted', () => updateCallLayout()); } } catch (e) { /* ignore */ }
    byId('callRemote').innerHTML = ''; byId('callRemote').appendChild(el);
  }
  updateCallLayout();
}
async function setCam(on) {
  const room = callSt.room; if (!room) return;
  const lk = window.LivekitClient;
  await room.localParticipant.setCameraEnabled(on);
  callSt.camOn = on;
  if (on) { const pub = room.localParticipant.getTrackPublication(lk.Track.Source.Camera); if (pub && pub.track) pub.track.attach(byId('callLocal')); }
  byId('callCamBtn').classList.toggle('active', on);
  updateCallLayout();
}
async function joinRoom() {
  const lk = await loadLiveKit().catch(() => { throw new Error('Could not load the calling library — check your connection.'); });
  const idToken = await auth.currentUser.getIdToken();
  let res;
  try { res = await fetch(API_BASE + '/api/livekit-token', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken }, body: JSON.stringify({ callId: callSt.id, name: state.me.name }) }); }
  catch (e) { throw new Error("Can't reach the call server."); }
  if (!res.ok) { let msg = ''; try { const j = await res.json(); msg = j.message || j.error; } catch (e) {} throw new Error(msg || 'Call server error (' + res.status + ').'); }
  const { token, url } = await res.json();
  if (callSt.ended || !callSt.id) return;
  const room = new lk.Room({ adaptiveStream: true, dynacast: true, audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  callSt.room = room;
  room.on(lk.RoomEvent.TrackSubscribed, (track) => attachRemote(track));
  room.on(lk.RoomEvent.TrackUnsubscribed, (track) => { track.detach().forEach(el => el.remove()); if (callSt.remoteVideoTrack === track) callSt.remoteVideoTrack = null; updateCallLayout(); });
  room.on(lk.RoomEvent.TrackMuted, () => updateCallLayout()); room.on(lk.RoomEvent.TrackUnmuted, () => updateCallLayout());
  room.on(lk.RoomEvent.ParticipantConnected, () => markLive());
  room.on(lk.RoomEvent.ParticipantDisconnected, () => { if (!callSt.ended) endCall('peer'); });
  room.on(lk.RoomEvent.Disconnected, () => { if (!callSt.ended && callSt.connected) endCall('lost'); });
  await room.connect(url, token);
  await room.localParticipant.setMicrophoneEnabled(true);
  if (callSt.kind === 'video') await setCam(true);
  if (room.remoteParticipants && room.remoteParticipants.size) markLive();
}
function handleCallError(err) {
  console.error('call:', err);
  const denied = err && (err.name === 'NotAllowedError' || /permission|denied/i.test(err.message || ''));
  toast(denied ? 'Allow microphone' + (callSt.kind === 'video' ? ' and camera' : '') + ' access to make calls.' : ((err && err.message) || 'The call could not connect.'));
  endCall('error');
}
function watchCallDoc(id) {
  if (callSt.unsub) callSt.unsub();
  callSt.unsub = onSnapshot(doc(db, 'calls', id), (snap) => {
    if (callSt.id !== id || callSt.ended) return;
    if (!snap.exists()) { endCall('remote', true); return; }
    const d = snap.data();
    if (d.status === 'active' && callSt.role === 'caller' && !callSt.connected) { ringStop(); clearTimeout(callSt.ringTimeout); setCallUI('connecting'); }
    if (CALL_DONE.includes(d.status)) {
      if (callSt.role === 'caller' && !callSt.connected) toast(d.status === 'busy' ? 'They are on another call' : d.status === 'declined' ? 'Call declined' : 'No answer');
      endCall('remote', true, d.status);
    }
  }, () => {});
}
async function startCall(contactId, kind = 'voice') {
  if (callSt.id || callSt.role) { toast('You are already in a call'); return; }
  const peer = contacts[contactId];
  if (!peer) { toast('Add this person as a contact first'); return; }
  if (isBlocked(contactId)) { toast('Unblock this contact to call them'); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast("Calls aren't supported in this browser."); return; }
  const chat = Object.values(chats).find(c => !c.isGroup && (c.participants || []).includes(contactId));
  Object.assign(callSt, { id: null, peerId: contactId, kind, role: 'caller', room: null, connected: false, ended: false, muted: false, camOn: false, accepted: false, chatId: chat ? chat.id : null });
  paintCallPeer(peer); setCallUI('outgoing'); ringStart('out');
  let ref;
  try { ref = doc(collection(db, 'calls')); apiCall('/api/call-notify', { callId: ref.id }).catch(() => {}); await setDoc(ref, { from: state.me.uid, fromName: state.me.name, to: contactId, participants: [state.me.uid, contactId], chatId: callSt.chatId, kind, status: 'ringing', createdAt: serverTimestamp() }); }
  catch (e) { console.error(e); toast('Could not start the call — check your connection.'); finishCall(); return; }
  callSt.id = ref.id;
  watchCallDoc(ref.id);
  callSt.ringTimeout = setTimeout(() => { if (!callSt.connected) { toast('No answer'); endCall('missed'); } }, 45000);
  joinRoom().catch(handleCallError);
}
function incomingCall(id, d) {
  if (isBlocked(d.from)) { updateDoc(doc(db, 'calls', id), { status: 'declined' }).catch(() => {}); return; }
  if (callSt.id === id) return;                                                // same call already showing (push tap + live listener)
  if (callSt.id || callSt.role) { updateDoc(doc(db, 'calls', id), { status: 'busy' }).catch(() => {}); return; }
  Object.assign(callSt, { id, peerId: d.from, kind: d.kind === 'video' ? 'video' : 'voice', role: 'callee', room: null, connected: false, ended: false, muted: false, camOn: false, accepted: false, chatId: d.chatId || null });
  const show = (peer) => {
    if (callSt.id !== id) return;
    paintCallPeer(peer); setCallUI('incoming'); ringStart('in');
    watchCallDoc(id);
    callSt.ringTimeout = setTimeout(() => { if (!callSt.accepted) endCall('missed', true); }, 45000);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') { try { new Notification('Incoming ' + callSt.kind + ' call', { body: contactNicknames[peer.id] || peer.name, icon: 'icon.png', tag: 'velo-call' }); } catch (e) {} }
  };
  if (contacts[d.from]) show(contacts[d.from]);
  else getDoc(doc(db, 'veloUsers', d.from)).then(s => { const p = Object.assign({ id: d.from }, s.exists() ? s.data() : { name: d.fromName || 'Unknown' }); contacts[d.from] = p; show(p); }).catch(() => show({ id: d.from, name: d.fromName || 'Unknown' }));
}
function attachCallsListener() {
  if (unsubCalls) unsubCalls();
  unsubCalls = onSnapshot(query(collection(db, 'calls'), where('to', '==', state.me.uid)), (snap) => {
    snap.docChanges().forEach(ch => {
      if (ch.type !== 'added') return;
      const d = ch.doc.data();
      if (d.status === 'ringing' && Date.now() - tsMillis(d.createdAt) < 60000) incomingCall(ch.doc.id, d);
    });
  }, () => {});
}
byId('callAcceptBtn').addEventListener('click', async () => {
  if (callSt.role !== 'callee' || callSt.accepted) return;
  callSt.accepted = true;
  try { window.VeloAndroid && window.VeloAndroid.cancelCall(String(callSt.id || '')); } catch (e) { /* ignore */ }   // stop the notification ringing
  ringStop(); clearTimeout(callSt.ringTimeout);
  setCallUI('connecting');
  try { await updateDoc(doc(db, 'calls', callSt.id), { status: 'active', answeredAt: serverTimestamp() }); await joinRoom(); }
  catch (e) { handleCallError(e); }
});
function finishCall() {
  callSt.remoteVideoTrack = null;
  try { if (window.VeloAndroid) { window.VeloAndroid.cancelCall(String(callSt.id || '')); window.VeloAndroid.callEnded(); } } catch (e) { /* ignore */ }
  clearInterval(callSt.timer); clearTimeout(callSt.ringTimeout); ringStop();
  if (callSt.unsub) { callSt.unsub(); callSt.unsub = null; }
  const room = callSt.room;
  if (room) { try { room.disconnect(); } catch (e) {} }
  byId('callRemote').innerHTML = ''; byId('callAudio').innerHTML = '';
  const lv = byId('callLocal'); lv.srcObject = null;
  byId('callScreen').classList.add('hidden');
  byId('callScreen').classList.remove('has-video');
  Object.assign(callSt, { id: null, peerId: null, role: null, room: null, timer: null, ring: null, ringTimeout: null, connected: false, muted: false, camOn: false, ended: false, accepted: false, chatId: null, startedAt: 0 });
  byId('callMuteBtn').classList.remove('active'); byId('callCamBtn').classList.remove('active');
}
function endCall(reason, remote = false, remoteStatus = '') {
  if (callSt.ended) return;
  callSt.ended = true;
  try { window.VeloSound && VeloSound.play('call_end'); } catch (e) { /* ignore */ }
  const { id, role, peerId, kind, connected, accepted, chatId } = callSt;
  const secs = connected ? Math.round((Date.now() - callSt.startedAt) / 1000) : 0;
  let status = remoteStatus || 'ended';
  if (!remote) {
    if (reason === 'missed') status = 'missed';
    else if (role === 'callee' && !accepted) status = 'declined';
    else if (role === 'caller' && !connected) status = 'cancelled';
    if (id) updateDoc(doc(db, 'calls', id), { status }).catch(() => {});
  }
  if (peerId) {
    const type = role === 'caller' ? 'outgoing' : (accepted ? 'incoming' : 'missed');
    addCallLog({ contactId: peerId, name: (contacts[peerId] && contacts[peerId].name) || '', type, kind, ts: Date.now(), duration: secs });
  }
  if (role === 'caller' && chatId && chats[chatId]) {
    const label = connected ? '📞 ' + (kind === 'video' ? 'Video' : 'Voice') + ' call · ' + fmtDur(secs)
      : (status === 'declined' ? 'Call declined' : status === 'busy' ? 'Call not answered (busy)' : 'Missed ' + kind + ' call');
    addDoc(collection(db, 'chats', chatId, 'messages'), { system: true, text: label, ts: serverTimestamp() }).catch(() => {});
  }
  if (connected) toast('Call ended · ' + fmtDur(secs));
  finishCall();
  if (role === 'caller' && id) setTimeout(() => deleteDoc(doc(db, 'calls', id)).catch(() => {}), 6000);   // tidy up once the other side has seen it
}
byId('callEndBtn').addEventListener('click', () => endCall('user'));
byId('callMuteBtn').addEventListener('click', async () => {
  const room = callSt.room; if (!room) return;
  callSt.muted = !callSt.muted;
  try { await room.localParticipant.setMicrophoneEnabled(!callSt.muted); } catch (e) { callSt.muted = !callSt.muted; }
  byId('callMuteBtn').classList.toggle('active', callSt.muted);
});
byId('callCamBtn').addEventListener('click', async () => {
  if (!callSt.room) return;
  try { await setCam(!callSt.camOn); } catch (e) { toast('Allow camera access to use video.'); }
});

// ---------------------------------------------------------------------
// channels — local-only for now (see file header)
// ---------------------------------------------------------------------
function renderChannelsList() {
  const body = byId('channelsListBody');
  if (!body) return;
  const rows = Object.values(channels);
  body.innerHTML = rows.length ? rows.map(ch => {
    const last = ch.posts[ch.posts.length - 1];
    return `
      <button class="channel-row" data-ch="${ch.id}">
        ${avatarHTML(ch.id, ch.name, 'av-sm')}
        <div class="mid">
          <div class="top-line"><span class="name">${escapeHTML(ch.name)}</span><span class="time">${last ? timeLabel(last.ts) : ''}</span></div>
          <div class="subs">${escapeHTML([ch.category, ch.isPublic === false ? 'Private' : (ch.category ? 'Public' : ''), ch.subs + ' subscriber' + (ch.subs === '1' ? '' : 's')].filter(Boolean).join(' · '))}</div>
        </div>
      </button>`;
  }).join('') : `<div class="empty-state"><div class="ic"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11a9 9 0 0 1 9-9"/><path d="M4 5a15 15 0 0 1 15 15"/><circle cx="5" cy="19" r="2"/></svg></div><h3>No channels yet</h3><div>Tap + to start your own, or search to follow one.</div></div>`;
  $$('#channelsListBody [data-ch]').forEach(b => b.addEventListener('click', () => openChannel(b.dataset.ch)));
}
function openChannel(id) {
  const ch = channels[id];
  if (!ch) return;
  state.currentChannelId = id;
  setAvatar(byId('channelFeedAvatar'), ch.id, ch.name, 'av-sm');
  byId('channelFeedName').textContent = ch.name;
  byId('channelFeedSubs').textContent = [ch.category, ch.category ? (ch.isPublic === false ? 'Private' : 'Public') : '', ch.subs + ' subscriber' + (ch.subs === '1' ? '' : 's')].filter(Boolean).join(' · ');
  byId('channelComposer').classList.toggle('hidden', !ch.owner);
  byId('channelReadOnlyNote').classList.toggle('hidden', !!ch.owner);
  renderChannelFeed();
  showScreen('screen-channel-feed');
}
function renderChannelFeed() {
  const ch = channels[state.currentChannelId];
  byId('channelFeedBody').innerHTML = ch.posts.length
    ? ch.posts.slice().reverse().map(p => `<div class="channel-post">${escapeHTML(p.text)}<div class="ptime">${timeLabel(p.ts)}</div></div>`).join('')
    : `<div class="empty-state"><h3>No posts yet</h3>${ch.about ? `<div>${escapeHTML(ch.about)}</div>` : ''}</div>`;
}
function saveChannels() {
  if (!state.me) return;
  try { localStorage.setItem('velo:channels:' + state.me.uid, JSON.stringify(channels)); } catch (e) {}
}
function loadChannels() {
  Object.keys(channels).forEach(k => delete channels[k]);
  if (!state.me) return;
  try { Object.assign(channels, JSON.parse(localStorage.getItem('velo:channels:' + state.me.uid) || '{}')); } catch (e) {}
}
const CH_CATEGORIES = ['News', 'Education', 'Entertainment', 'Technology', 'Sports', 'Business', 'Music', 'Lifestyle', 'Other'];
const CH_STEPS = [
  { key: 'name', q: 'What is your channel called?', hint: 'Pick a name people will remember (3–40 characters).', type: 'text', max: 40, placeholder: 'e.g. KS Tech Updates',
    valid: v => v.length >= 3 || 'Give your channel a name with at least 3 characters.' },
  { key: 'about', q: 'What is it about?', hint: 'One or two sentences so people know what to expect.', type: 'area', max: 200, placeholder: 'Daily tips, news and updates about…',
    valid: v => v.length >= 5 || 'Tell us a little about it (at least 5 characters).' },
  { key: 'category', q: 'Which category fits best?', hint: 'This helps people find your channel.', type: 'chips',
    valid: v => !!v || 'Pick a category.' },
  { key: 'visibility', q: 'Who can find your channel?', hint: 'You can post either way — this decides who can discover it.', type: 'cards',
    options: [{ v: 'public', t: 'Public', d: 'Anyone on Velo can find and follow it' }, { v: 'private', t: 'Private', d: 'Only people you invite can follow it' }],
    valid: v => !!v || 'Choose who can find it.' },
];
const cw = { step: 0, data: {} };
function renderCwStep() {
  const s = CH_STEPS[cw.step];
  byId('cwStep').textContent = 'Step ' + (cw.step + 1) + ' of ' + CH_STEPS.length;
  byId('cwBar').style.width = Math.round((cw.step + 1) / CH_STEPS.length * 100) + '%';
  byId('cwBack').textContent = cw.step === 0 ? 'Cancel' : 'Back';
  byId('cwNext').textContent = cw.step === CH_STEPS.length - 1 ? 'Create channel' : 'Next';
  let input = '';
  const cur = cw.data[s.key] || '';
  if (s.type === 'text') input = `<div class="field"><input id="cwInput" maxlength="${s.max}" placeholder="${escapeHTML(s.placeholder)}" value="${escapeHTML(cur)}" autocomplete="off"><span class="ac-count" id="cwCount">${cur.length}/${s.max}</span></div>`;
  else if (s.type === 'area') input = `<textarea class="cw-text" id="cwInput" maxlength="${s.max}" rows="4" placeholder="${escapeHTML(s.placeholder)}">${escapeHTML(cur)}</textarea><div class="cw-count" id="cwCount">${cur.length}/${s.max}</div>`;
  else if (s.type === 'chips') input = `<div class="cw-chips">${CH_CATEGORIES.map(x => `<button type="button" class="cw-chip ${cur === x ? 'on' : ''}" data-v="${x}">${x}</button>`).join('')}</div>`;
  else input = `<div class="cw-cards">${s.options.map(o => `<button type="button" class="cw-card ${cur === o.v ? 'on' : ''}" data-v="${o.v}"><b>${o.t}</b><span>${o.d}</span></button>`).join('')}</div>`;
  byId('cwBody').innerHTML = `<div class="cw-q">${s.q}</div><div class="cw-hint">${s.hint}</div>${input}<div class="cw-err" id="cwErr"></div>`;
  const inp = byId('cwInput');
  if (inp) {
    inp.addEventListener('input', () => { cw.data[s.key] = inp.value; byId('cwCount').textContent = inp.value.length + '/' + s.max; byId('cwErr').textContent = ''; });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && s.type === 'text') byId('cwNext').click(); });
    setTimeout(() => inp.focus(), 80);
  }
  $$('#cwBody [data-v]').forEach(b => b.addEventListener('click', () => {
    cw.data[s.key] = b.dataset.v;
    $$('#cwBody [data-v]').forEach(x => x.classList.toggle('on', x === b));
    byId('cwErr').textContent = '';
  }));
}
function openChannelWizard() { cw.step = 0; cw.data = {}; renderCwStep(); showModal('channelWizard'); }
byId('cwBack').addEventListener('click', () => { if (cw.step === 0) hideModal('channelWizard'); else { cw.step--; renderCwStep(); } });
byId('cwNext').addEventListener('click', () => {
  const s = CH_STEPS[cw.step];
  const val = String(cw.data[s.key] || '').trim();
  const res = s.valid(val);
  if (res !== true) { const e = byId('cwErr'); e.textContent = res; e.classList.remove('shake'); void e.offsetWidth; e.classList.add('shake'); return; }
  cw.data[s.key] = val;
  if (cw.step < CH_STEPS.length - 1) { cw.step++; renderCwStep(); return; }
  const id = 'ch-' + Date.now();
  channels[id] = { id, name: cw.data.name, about: cw.data.about, category: cw.data.category, isPublic: cw.data.visibility === 'public', subs: '1', owner: true, posts: [], createdAt: Date.now() };
  saveChannels();
  hideModal('channelWizard');
  renderChannelsList();
  toast('Channel created — you can post updates now');
  openChannel(id);
});
function createChannel() { openChannelWizard(); }
byId('createChannelBtn').addEventListener('click', createChannel);
byId('channelSendBtn').addEventListener('click', () => {
  const text = byId('channelMsgInput').value.trim();
  if (!text) return;
  channels[state.currentChannelId].posts.push({ text, ts: Date.now() });
  saveChannels();
  byId('channelMsgInput').value = '';
  renderChannelFeed();
  renderChannelsList();
});
byId('channelFeedBack').addEventListener('click', () => goBack('screen-channels'));
byId('channelsBack').addEventListener('click', () => goBack('screen-main'));

// ---------------------------------------------------------------------
// chat conversation — real-time messages via Firestore
// ---------------------------------------------------------------------
function findMsg(chatId, msgId) { return chats[chatId]?.messages.find(m => m.id === msgId); }
function ticksHTML(st, animate) {
  const rt = (c) => '<path class="' + c + '" d="M7 12L11.5757 16.5757C11.8101 16.8101 12.1899 16.8101 12.4243 16.5757L22 7"/>';
  const lt = '<path class="t1" d="M1.5 12.5L5.57574 16.5757C5.81005 16.8101 6.18995 16.8101 6.42426 16.5757L9 14"/><path class="t1" d="M16 7L12 11"/>';
  const svg = st === 'sent'
    ? '<svg viewBox="0 5 24 14" aria-label="Sent">' + rt('t1') + '</svg>'
    : '<svg viewBox="0 5 24 14" aria-label="' + (st === 'read' ? 'Seen' : 'Delivered') + '">' + lt + rt('t2') + '</svg>';
  return '<span class="ticks ' + st + (animate ? ' pop' : '') + '">' + svg + '</span>';
}
function bubbleRowHTML(m) {
  if (m.system) return `<div class="bubble system">${escapeHTML(m.text)}</div>`;
  const out = m.from === state.me.uid;
  const quoteHTML = m.replyTo
    ? `<div class="quote" data-rid="${escapeHTML(m.replyTo.id || '')}"><div class="qn">${escapeHTML(m.replyTo.sender)}</div><div class="qt">${escapeHTML(m.replyTo.text)}</div></div>` : '';
  let bodyHTML, bubbleClass = 'bubble';
  if (m.kind === 'image') {
    bubbleClass += ' img-bubble';
    bodyHTML = `<img src="${safeMediaSrc(m.imgSrc, 'image')}" alt="photo">${m.text ? `<div class="cap">${formatMessageHTML(m.text)}</div>` : ''}`;
  } else if (m.kind === 'poll') {
    bubbleClass += ' poll-bubble';
    bodyHTML = pollHTML(m);
  } else if (m.kind === 'order') {
    bubbleClass += ' order-bubble';
    bodyHTML = orderHTML(m, out);
  } else if (m.kind === 'voice') {
    bubbleClass += ' voice-b';
    bodyHTML = voiceHTML(m);
  } else {
    bodyHTML = formatMessageHTML(m.text || '') + linkCardHTML(m.link);
  }
  let tk = '';
  if (out) {
    const st = tickState(chats[state.currentChatId], m);
    const prev = tickPrev[m.id];
    if (prev !== st) { tickPrev[m.id] = st; if (prev || Date.now() - m.ts < 5000) tickAnimUntil[m.id] = Date.now() + 900; }
    tk = ticksHTML(st, (tickAnimUntil[m.id] || 0) > Date.now());
  }
  const meta = `<div class="meta">${m.imported ? 'Imported · ' : ''}${m.forwarded ? 'Forwarded · ' : ''}${m.edited ? 'Edited · ' : ''}${bubbleTime(m.ts)} ${tk}</div>`;
  const reaction = reactionsHTML(m);
  return `<div class="bubble-row ${out ? 'out' : 'in'}${m._fresh ? ' fresh' : ''}${m._first ? ' first' : ''}${m._i != null ? ' imp-in' : ''}" data-msg="${m.id}"${m._i != null ? ` style="--i:${m._i}"` : ''}>
      <div class="bubble-wrap"><div class="${bubbleClass}">${quoteHTML}${bodyHTML}${meta}</div>${reaction}</div>
    </div>`;
}
function isNearBottom() {
  const body = byId('threadBody');
  if (!body || !body.scrollHeight) return true;
  return body.scrollHeight - body.scrollTop - body.clientHeight < 160;
}
function updateScrollFab() {
  byId('scrollFab').classList.toggle('show', !isNearBottom());
  const n = byId('scrollFabN');
  if (state.unseenInThread > 0) { n.textContent = state.unseenInThread; n.classList.remove('hidden'); }
  else n.classList.add('hidden');
}
byId('threadBody').addEventListener('scroll', () => {
  updateScrollFab();
  if (isNearBottom()) { state.unseenInThread = 0; byId('scrollFabN').classList.add('hidden'); }
});
byId('scrollFab').addEventListener('click', () => {
  const body = byId('threadBody');
  body.scrollTop = body.scrollHeight;
  state.unseenInThread = 0;
  updateScrollFab();
});
function bindBubbleInteractions() {
  $$('#threadBody .bubble-row[data-msg]').filter(veloOnce('lp')).forEach(row => {
    bindLongPress(row, () => openReactPop(state.currentChatId, row.dataset.msg), null);
  });
  $$('#threadBody .rx').filter(veloOnce('rx')).forEach(chip => chip.addEventListener('click', () => setReaction(state.currentChatId, chip.dataset.mid, chip.dataset.e)));
  $$('#threadBody .poll-opt').filter(veloOnce('po')).forEach(btn => btn.addEventListener('click', () => votePoll(btn.dataset.poll, Number(btn.dataset.opt))));
  bindThreadExtras();
  const lock = byId('e2eNotice');
  if (lock && veloOnce('e2e')(lock)) lock.addEventListener('click', () => toast('Velo uses end-to-end encryption, so only you and the recipient can read messages.'));
}
function dayLabel(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
function threadBodyHTML(chat) {
  const anim = state.impAnim && Date.now() < state.impAnim.until ? state.impAnim.ids : null;
  let lastDay = '', out = '', n = 0, prevFrom = null;
  const seen = state.renderedIds[chat.id] || (state.renderedIds[chat.id] = new Set());
  const firstRender = seen.size === 0;
  for (const m of chat.messages) {
    if (!m.system && isBlocked(m.from)) continue;
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { lastDay = day; prevFrom = null; out += `<div class="day-sep">${dayLabel(m.ts)}</div>`; }
    m._i = (anim && anim.has(m.id)) ? n++ : null;
    m._fresh = !firstRender && !seen.has(m.id) && !m.system;
    m._first = !m.system && m.from !== prevFrom;
    prevFrom = m.system ? null : m.from;
    seen.add(m.id);
    out += bubbleRowHTML(m);
  }
  return out;
}
function pollHTML(m) {
  const opts = m.options || [], votes = m.votes || {};
  const total = Object.keys(votes).length, mine = votes[state.me.uid];
  return `<div class="poll"><div class="poll-q">📊 ${escapeHTML(m.question || '')}</div>` + opts.map((o, i) => {
    const c = Object.values(votes).filter(v => v === i).length;
    const pct = total ? Math.round(c * 100 / total) : 0;
    return `<button class="poll-opt ${mine === i ? 'mine' : ''}" data-poll="${m.id}" data-opt="${i}"><span class="fill" style="width:${pct}%"></span><span class="lbl">${escapeHTML(o)}</span><span class="pct">${c}</span></button>`;
  }).join('') + `<div class="poll-foot">${total} vote${total === 1 ? '' : 's'}</div></div>`;
}
async function votePoll(msgId, idx) {
  const chatId = state.currentChatId, msg = findMsg(chatId, msgId);
  if (!msg) return;
  const mine = msg.votes && msg.votes[state.me.uid];
  try {
    await updateDoc(doc(db, 'chats', chatId, 'messages', msgId), { ['votes.' + state.me.uid]: mine === idx ? deleteField() : idx });
  } catch (err) { console.error(err); toast('Could not register your vote.'); }
}
function renderThread(opts = {}) {
  const { showTyping = !!state.peerTyping[state.currentChatId], forceScroll = false } = opts;
  const chat = chats[state.currentChatId];
  const body = byId('threadBody');
  if (!chat) { body.innerHTML = ''; return; }
  const wasNearBottom = isNearBottom();
  let html = `<div class="bubble system lock" id="e2eNotice"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3"/></svg>Messages here are end-to-end encrypted. Tap to learn more.</div>`;
  if (!chat.messages.length) html += `<div class="bubble system">No messages yet — say hello 👋</div>`;
  else html += threadBodyHTML(chat);
  if (showTyping) html += `<div class="bubble-row in"><div class="bubble-wrap"><div class="bubble typing"><div class="typing-dots"><span></span><span></span><span></span></div></div></div></div>`;
  if (window.veloMorph) window.veloMorph(body, html); else body.innerHTML = html;
  if (forceScroll || wasNearBottom) body.scrollTop = body.scrollHeight;
  bindBubbleInteractions();
  updateScrollFab();
  reactPopAfterRender();
}
function refreshChatHeader(chatId) {
  const chat = chats[chatId];
  if (!chat) return;
  const name = chatDisplayName(chat);
  setAvatar(byId('chatHeaderAvatar'), chatId, name, 'av-sm');
  byId('chatHeaderName').textContent = name;
  setHeaderStatus(chat);
}
async function markIncomingAsRead(chatId) {
  const chat = chats[chatId];
  if (!chat || !state.me) return;
  const me = state.me.uid;
  const unread = chat.messages.filter(m => !m.system && m.from !== me && (m.status !== 'read' || (m.readBy && !hasKey(m.readBy, me))));
  for (const m of unread) await stampRead(chatId, m);
  if (unreadCount(chat) > 0) {
    updateDoc(doc(db, 'chats', chatId), { ['unreadBy.' + state.me.uid]: 0 }).catch(() => {});
    chat.unreadBy = Object.assign({}, chat.unreadBy, { [state.me.uid]: 0 });
  }
}
function attachMessagesListener(chatId) {
  if (unsubMessages) unsubMessages();
  let firstSnap = true;
  const q = query(collection(db, 'chats', chatId, 'messages'), orderBy('ts', 'asc'), limitToLast(1500));
  unsubMessages = onSnapshot(q, (snap) => {
    const chat = chats[chatId];
    if (!chat) return;
    let msgs = snap.docs.map(d => { const x = d.data({ serverTimestamps: 'estimate' }); return Object.assign({ id: d.id }, x, { ts: tsMillis(x.ts) }); });
    if (chat.disappearMs) {
      const cutoff = Date.now() - chat.disappearMs;
      msgs.filter(m => !m.system && m.ts < cutoff).slice(0, 40).forEach(m => deleteDoc(doc(db, 'chats', chatId, 'messages', m.id)).catch(() => {}));
      msgs = msgs.filter(m => m.system || m.ts >= cutoff);
    }
    chat.messages = msgs;
    chat._preloaded = true;
    if (state.currentChatId === chatId) {
      renderThread({ forceScroll: firstSnap });
      markIncomingAsRead(chatId);
    }
    firstSnap = false;
    renderChatList(byId('chatSearch').value);
  }, (err) => console.error(err));
}
let typingDebounce = null;
function setTypingState(chatId, isTyping) {
  if (!chatId || !state.me) return;
  setDoc(doc(db, 'chats', chatId, 'typing', state.me.uid), { typing: isTyping, ts: serverTimestamp() }, { merge: true }).catch(() => {});
}
let typingClear = null;
function attachTypingListener(chatId) {
  if (unsubTyping) unsubTyping();
  unsubTyping = onSnapshot(collection(db, 'chats', chatId, 'typing'), (snap) => {
    if (state.currentChatId !== chatId) return;
    const now = Date.now();
    const typing = snap.docs.some(d => d.id !== state.me.uid && d.data().typing && now - tsOrZero(d.data().ts || now) < 8000);
    const was = !!state.peerTyping[chatId];
    state.peerTyping[chatId] = typing;
    clearTimeout(typingClear);
    if (typing) typingClear = setTimeout(() => { state.peerTyping[chatId] = false; if (state.currentChatId === chatId) { setHeaderStatus(chats[chatId]); renderThread(); } }, 8000);
    if (chats[chatId]) setHeaderStatus(chats[chatId]);
    if (typing !== was) renderThread({ showTyping: typing });
  }, () => {});
}
function openChat(chatId) {
  if (!chatId) return;
  bizOpenId = chatId; bizOpenAt = Date.now();
  if (state.currentChatId && state.currentChatId !== chatId) flushDraft();
  let chat = chats[chatId];
  if (!chat) chat = chats[chatId] = { id: chatId, participants: [], isGroup: false, messages: [], pinned: false, muted: false, archived: false, unreadBy: {} };
  state.currentChatId = chatId;
  state.unseenInThread = 0;
  state.renderedIds[chatId] = new Set();
  if (state.editing && state.editing.chatId !== chatId) cancelEdit();
  applyWallpaper(chatId);
  paintSchedBar();
  if (!state.editing) { byId('msgInput').value = draftOf(chatId); updateSendButton(); }
  hideLinkPreview(); lp.dismissed = ''; closeEmoji(); scheduleLinkPreview();
  refreshChatHeader(chatId);
  closeReactPop(); closeMsgInfo();
  shopSync();
  state.replyTarget = null;
  byId('replyPreview').classList.add('hidden');
  updateSendButton();
  renderThread({ forceScroll: true });
  attachMessagesListener(chatId);
  attachTypingListener(chatId);
  markIncomingAsRead(chatId);
  renderChatList(byId('chatSearch').value);
  showScreen('screen-chat');
}
byId('chatBack').addEventListener('click', () => { flushDraft(); goBack('screen-main'); renderChatList(byId('chatSearch').value); });
byId('chatHeaderInfo').addEventListener('click', () => openProfile(state.currentChatId, 'screen-chat'));
function callFromChat(kind) {
  const chat = chats[state.currentChatId];
  const other = chat ? otherParticipant(chat) : null;
  if (other) startCall(other.id, kind); else toast('Calls work in one-to-one chats');
}
byId('startVoiceCall').addEventListener('click', () => callFromChat('voice'));
byId('startVideoCall').addEventListener('click', () => callFromChat('video'));

async function sendMessage() {
  const input = byId('msgInput');
  const text = input.value.trim();
  const chatId = state.currentChatId;
  if (!text || !chatId) return;
  if (state.editing) { await saveEdit(text); return; }
  const chat = chats[chatId];
  const peer = chat && !chat.isGroup ? otherParticipant(chat) : null;
  if (peer && isBlocked(peer.id)) { toast('Unblock this contact to send messages'); return; }
  const linkInfo = linkForSend(text);
  input.value = '';
  writeDraft(chatId, '');
  hideLinkPreview(); lp.dismissed = '';
  closeEmoji();
  updateSendButton();
  const sb = byId('sendMsgBtn'); sb.classList.remove('fly'); void sb.offsetWidth; sb.classList.add('fly'); setTimeout(() => sb.classList.remove('fly'), 600);
  const msgData = { from: state.me.uid, text, ts: serverTimestamp(), status: 'sent' };
  if (linkInfo) msgData.link = linkInfo;
  if (state.replyTarget) { msgData.replyTo = state.replyTarget; state.replyTarget = null; byId('replyPreview').classList.add('hidden'); }
  try {
    await addDoc(collection(db, 'chats', chatId, 'messages'), msgData);
    const updates = { lastMessage: { text, ts: serverTimestamp(), from: state.me.uid } };
    (chat.participants || []).filter(p => p !== state.me.uid).forEach(uid => { updates['unreadBy.' + uid] = increment(1); });
    updateDoc(doc(db, 'chats', chatId), updates).catch((err) => console.error(err));
  } catch (err) {
    console.error(err);
    toast('Message failed to send — check your connection.');
  }
  setTypingState(chatId, false);
}
function updateSendButton() {
  autosizeComposer();
  const hasText = byId('msgInput').value.trim().length > 0;
  byId('sendMsgBtn').classList.toggle('mic-btn', !hasText);
  byId('sendBtnIcon').innerHTML = hasText
    ? '<path d="m22 2-11 11M22 2l-7 20-4-9-9-4Z"/>'
    : '<path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"/><path d="M19 11a7 7 0 0 1-14 0M12 18v3"/>';
}
byId('msgInput').addEventListener('input', () => {
  updateSendButton();
  if (!state.currentChatId) return;
  setTypingState(state.currentChatId, true);
  clearTimeout(typingDebounce);
  typingDebounce = setTimeout(() => setTypingState(state.currentChatId, false), 2500);
});


/* Sends a plain text message to a specific chat (used by Business: invoices, product cards, automatic replies).
   Same fields as a normal message, so the chat rules treat it the same way. */
async function sendTextTo(chatId, text) {
  const chat = chats[chatId];
  if (!chat || !text || !state.me) return false;
  const peer = !chat.isGroup ? otherParticipant(chat) : null;
  if (peer && isBlocked(peer.id)) return false;
  try {
    await addDoc(collection(db, 'chats', chatId, 'messages'), { from: state.me.uid, text, ts: serverTimestamp(), status: 'sent' });
    const updates = { lastMessage: { text, ts: serverTimestamp(), from: state.me.uid } };
    (chat.participants || []).filter(p => p !== state.me.uid).forEach(uid => { updates['unreadBy.' + uid] = increment(1); });
    updateDoc(doc(db, 'chats', chatId), updates).catch((err) => console.error(err));
    return true;
  } catch (err) { console.error(err); return false; }
}
async function sendRichMessage(fields, preview) {
  const chatId = state.currentChatId, chat = chats[chatId];
  if (!chat) return false;
  const peer = !chat.isGroup ? otherParticipant(chat) : null;
  if (peer && isBlocked(peer.id)) { toast('Unblock this contact to send messages'); return false; }
  try {
    await addDoc(collection(db, 'chats', chatId, 'messages'), Object.assign({ from: state.me.uid, ts: serverTimestamp(), status: 'sent' }, fields));
    const updates = { lastMessage: { text: preview, ts: serverTimestamp(), from: state.me.uid } };
    (chat.participants || []).filter(p => p !== state.me.uid).forEach(uid => { updates['unreadBy.' + uid] = increment(1); });
    updateDoc(doc(db, 'chats', chatId), updates).catch((err) => console.error(err));
    return true;
  } catch (err) { console.error(err); toast('Could not send — check your connection.'); return false; }
}
byId('imageFileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !state.currentChatId) return;
  try {
    const dataUrl = await compressImageToDataURL(file, 1100, 0.7);
    if (dataUrl.length > 900 * 1024) { toast('That photo is still too large after compression — try a smaller one.'); return; }
    if (await sendRichMessage({ kind: 'image', imgSrc: dataUrl, text: '' }, '📷 Photo')) toast('Photo sent');
  } catch (err) { console.error(err); toast('Could not read that photo.'); }
});

// ---------------------------------------------------------------------
// message action sheet: reply / forward / copy / star / react / delete
// ---------------------------------------------------------------------
function openMsgActionSheet(chatId, msgId) {
  state.longPressMsg = { chatId, msgId };
  const msg = findMsg(chatId, msgId);
  if (!msg || msg.system) return;
  byId('actStarLabel').textContent = msg.starred ? 'Unstar' : 'Star';
  byId('actEdit').classList.toggle('hidden', !(msg.from === state.me.uid && !msg.kind));
  openSheetById('msgActionSheet');
}
byId('actReply').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  const msg = findMsg(chatId, msgId);
  const senderName = msg.from === state.me.uid ? (state.me?.name || 'You') : chatDisplayName(chats[chatId]);
  state.replyTarget = { id: msgId, sender: senderName, text: previewText(msg) };
  byId('replyPreviewName').textContent = 'Replying to ' + state.replyTarget.sender;
  byId('replyPreviewText').textContent = state.replyTarget.text;
  byId('replyPreview').classList.remove('hidden');
  closeOpenSheet();
  byId('msgInput').focus();
});
byId('cancelReply').addEventListener('click', () => { state.replyTarget = null; byId('replyPreview').classList.add('hidden'); });
byId('actForward').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  state.forwardMessage = findMsg(chatId, msgId);
  closeOpenSheet();
  openNewChatModal('forward');
});
byId('actCopy').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  const msg = findMsg(chatId, msgId);
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(msg.text || '').catch(() => {});
  closeOpenSheet();
  toast('Copied');
});
byId('actStar').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  const msg = findMsg(chatId, msgId);
  msg.starred = !msg.starred;
  closeOpenSheet();
  renderThread();
  toast(msg.starred ? 'Added to Starred Messages' : 'Removed from Starred Messages');
});
byId('actDelete').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  closeOpenSheet();
  confirmAction('Delete message?', 'This removes it for everyone in the chat.', async () => {
    try { await deleteDoc(doc(db, 'chats', chatId, 'messages', msgId)); }
    catch (err) { console.error(err); toast('Could not delete — check your connection.'); }
  });
});

// ---------------------------------------------------------------------
// friend profile
// ---------------------------------------------------------------------
function openProfile(chatId, returnScreen) {
  if (!chatId) return;
  const chat = chats[chatId];
  if (!chat) return;
  const c = otherParticipant(chat);
  state.currentProfileId = chatId;
  state.profileReturnScreen = returnScreen || 'screen-main';
  const name = chatDisplayName(chat);
  setAvatar(byId('profileAvatar'), chatId, name, 'av-lg');
  byId('profileName').textContent = name;
  byId('profileUsername').textContent = (c && c.username) ? '@' + c.username : '';
  const unRow = byId('profileUsername').closest('.info-row'); if (unRow) unRow.classList.toggle('hidden', !(c && c.username));
  byId('profilePhone').textContent = c ? c.veloId : '';
  const bioRow = byId('profileBioRow');
  bioRow.classList.toggle('hidden', !(c && c.bio));
  byId('profileBio').textContent = (c && c.bio) || '';
  byId('profileNameRow').classList.toggle('editable', !chat.isGroup);
  paintProfileStatus(chat);
  byId('profileGroupName').textContent = name;
  syncProfileExtras(chat);
  if (window.__bizProfile) window.__bizProfile(chat);
  showScreen('screen-profile');
}
byId('profileBack').addEventListener('click', () => goBack(state.profileReturnScreen));
byId('profileCreateGroup').addEventListener('click', () => {
  const other = otherParticipant(chats[state.currentProfileId]);
  openGroupModal(other?.id);
});
function callFromProfile(kind) {
  const chat = chats[state.currentProfileId], other = chat && otherParticipant(chat);
  if (other) startCall(other.id, kind); else toast('Calls work in one-to-one chats');
}
byId('profileVoiceCall').addEventListener('click', () => callFromProfile('voice'));
byId('profileVideoCall').addEventListener('click', () => callFromProfile('video'));
byId('profileOpenChat').addEventListener('click', () => openChat(state.currentProfileId));
byId('profileDelete').addEventListener('click', () => {
  const chatId = state.currentProfileId;
  const name = chatDisplayName(chats[chatId]);
  confirmAction(chats[chatId] && chats[chatId].isNote ? 'Delete My Note?' : 'Delete this chat?', chats[chatId] && chats[chatId].isNote ? 'Your saved notes will be removed.' : `This removes "${name}" and your conversation for both of you.`, async () => {
    try { markNoteDismissed(chats[chatId]); await deleteDoc(doc(db, 'chats', chatId)); delete chats[chatId]; if (state.currentChatId === chatId) state.currentChatId = null; toast('Chat deleted'); renderChatList(); showScreen(isDesktop() ? 'screen-empty' : 'screen-main'); }
    catch (err) { console.error(err); toast('Could not delete — check your connection.'); }
  });
});

// ---------------------------------------------------------------------
// edit modal (bio, friend's name) + profile photo
// ---------------------------------------------------------------------
let editCfg = null;
function openEditModal(cfg) {
  editCfg = cfg;
  byId('editTitle').textContent = cfg.title;
  byId('editHint').textContent = cfg.hint || '';
  const inp = byId('editInput');
  inp.value = cfg.value || ''; inp.placeholder = cfg.placeholder || ''; inp.maxLength = cfg.max || 60;
  byId('editCount').textContent = inp.value.length + '/' + inp.maxLength;
  byId('editReset').classList.toggle('hidden', !cfg.resetLabel);
  if (cfg.resetLabel) byId('editReset').textContent = cfg.resetLabel;
  showModal('editModal');
  setTimeout(() => { inp.focus(); inp.select(); }, 80);
}
byId('editInput').addEventListener('input', (e) => { byId('editCount').textContent = e.target.value.length + '/' + e.target.maxLength; });
byId('editInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('editSave').click(); });
byId('editCancel').addEventListener('click', () => hideModal('editModal'));
byId('editReset').addEventListener('click', async () => { const cfg = editCfg; hideModal('editModal'); if (cfg && cfg.onReset) await cfg.onReset(); });
byId('editSave').addEventListener('click', async () => {
  const cfg = editCfg; if (!cfg) return;
  const v = byId('editInput').value.trim();
  if (!v && !cfg.allowEmpty) { toast('Please type something first'); return; }
  setBtnLoading(byId('editSave'), true);
  try { await cfg.onSave(v); hideModal('editModal'); }
  catch (err) { console.error(err); toast('Could not save — check your connection.'); }
  finally { setBtnLoading(byId('editSave'), false); }
});

// friend's name (only you see it)
function editFriendName() {
  const chat = chats[state.currentProfileId], peer = chat && otherParticipant(chat);
  if (!peer) { toast('Group names can be changed from the group settings'); return; }
  const refresh = () => {
    renderChatList(byId('chatSearch').value);
    openProfile(chat.id, state.profileReturnScreen);
    if (state.currentChatId === chat.id) refreshChatHeader(chat.id);
  };
  openEditModal({
    title: 'Edit name', value: chatDisplayName(chat), max: 40, placeholder: 'First and last name',
    hint: "Only you see this name. Their own Velo name stays ‘" + (peer.name || 'Unknown') + "’.",
    resetLabel: contactNicknames[peer.id] ? 'Use their Velo name' : '',
    onSave: async (v) => { setContactNickname(peer.id, v); refresh(); toast('Name updated'); },
    onReset: async () => { setContactNickname(peer.id, ''); refresh(); toast('Name reset'); },
  });
}
byId('profileNameRow').addEventListener('click', editFriendName);

// my bio
function paintMyBio() {
  const el = byId('acctBio'); if (!el || !state.me) return;
  el.textContent = state.me.bio || 'Add a short bio';
  el.classList.toggle('empty', !state.me.bio);
}
byId('acctBio').addEventListener('click', () => openEditModal({
  title: 'About / Bio', value: state.me.bio || '', max: 140, allowEmpty: true, placeholder: 'Tell your friends about you',
  hint: 'Your friends see this on your profile.',
  onSave: async (v) => { await updateDoc(doc(db, 'veloUsers', state.me.uid), { bio: v }); state.me.bio = v; paintMyBio(); toast('Bio saved'); },
}));

// my photo: centre-crop to a small square so it fits in the user document
async function saveMyPhoto(dataUrl) {
  await updateDoc(doc(db, 'veloUsers', state.me.uid), { photo: dataUrl || '' });
  state.me.photo = dataUrl || '';
  renderAccountScreen(); renderChatList(byId('chatSearch').value); renderStatusList();
}
byId('acctAvatarWrap').addEventListener('click', () => byId('photoFileInput').click());
byId('photoFileInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!/^image\//.test(f.type)) { toast('Please choose an image'); return; }
  const url = await openCropper(f, { aspect: 1, outW: 320, outH: 320, circle: true, quality: 0.82, title: 'Crop profile photo' });
  if (!url) return;
  try { await saveMyPhoto(url); toast('Profile photo updated'); }
  catch (err) { console.error(err); toast('Could not use that photo — try another.'); }
});
byId('acctPhotoRemove').addEventListener('click', async () => {
  try { await saveMyPhoto(''); toast('Profile photo removed'); } catch (err) { console.error(err); toast('Could not remove the photo.'); }
});

// =====================================================================
// v3 FEATURES — presence, ticks, typing, edit, schedule, voice notes,
// wallpapers, crop & adjust, image viewer, swipe-to-reply
// =====================================================================
const tsOrZero = (t) => (t && typeof t.toMillis === 'function') ? t.toMillis() : (typeof t === 'number' ? t : 0);
const mapMsgDoc = (d) => { const x = d.data({ serverTimestamps: 'estimate' }); return Object.assign({ id: d.id }, x, { ts: tsMillis(x.ts) }); };
const fmtDur = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

// ---------- messages are loaded while the splash screen shows ----------
async function preloadMessages(chatId) {
  const chat = chats[chatId];
  if (!chat) return;
  try {
    const mq = query(collection(db, 'chats', chatId, 'messages'), orderBy('ts', 'asc'), limitToLast(60));
    let snap = null;
    try { snap = await getDocsFromCache(mq); } catch (e2) { snap = null; }
    if (!snap || snap.empty) snap = await getDocs(mq);          // nothing saved on the phone yet: ask the server once
    let msgs = snap.docs.map(mapMsgDoc);
    if (chat.disappearMs) { const cutoff = Date.now() - chat.disappearMs; msgs = msgs.filter(m => m.system || m.ts >= cutoff); }
    chat.messages = msgs;
    chat._preloaded = true;
  } catch (e) { console.error('preload', e); }
}

// ---------- delivered receipts: the receiver's app stamps the chat when it has the message ----------
const deliverMarked = {};
function markDelivered(chatId, data) {
  const lm = data.lastMessage;
  if (!lm || !state.me || lm.from === state.me.uid) return;
  if (!((data.unreadBy || {})[state.me.uid] > 0)) return;
  const lmTs = tsOrZero(lm.ts);
  if (!lmTs || deliverMarked[chatId] === lmTs) return;
  if (tsOrZero((data.deliveredAt || {})[state.me.uid]) >= lmTs) return;
  deliverMarked[chatId] = lmTs;
  updateDoc(doc(db, 'chats', chatId), { ['deliveredAt.' + state.me.uid]: serverTimestamp() }).catch(() => {});
  stampDeliveredMsgs(chatId, tsOrZero((data.deliveredAt || {})[state.me.uid]));
}
const tickPrev = {}, tickAnimUntil = {};
function tickState(chat, m) {
  if (m.status === 'read') return 'read';
  if (!chat) return 'sent';
  const others = (chat.participants || []).filter(p => p !== state.me.uid);
  if (!others.length) return 'delivered';
  const da = chat.deliveredAt || {};
  return others.every(p => tsOrZero(da[p]) >= m.ts) ? 'delivered' : 'sent';
}

// ---------- online / last seen ----------
let presenceTimer = null;
function seenHidden() { return localStorage.getItem('velo:toggleLastSeen') === '0'; }
function presenceWrite(online) {
  if (!state.me || !state.me.uid) return;
  const data = seenHidden() ? { online: false, hideSeen: true } : { online, lastSeen: serverTimestamp(), hideSeen: false };
  updateDoc(doc(db, 'veloUsers', state.me.uid), data).catch(() => {});
}
function stopPresence() { clearInterval(presenceTimer); presenceTimer = null; }
function startPresence() {
  stopPresence();
  presenceWrite(!document.hidden);
  presenceTimer = setInterval(() => { if (!document.hidden) presenceWrite(true); }, 45000);
}
document.addEventListener('visibilitychange', () => {
  if (!state.me || !presenceTimer) return;
  presenceWrite(!document.hidden);
  if (!document.hidden) checkScheduled();
});
window.addEventListener('pagehide', () => { if (state.me && presenceTimer) presenceWrite(false); });
function presenceInfo(c) {
  if (!c || c.hideSeen || !c.lastSeen) return null;
  const ls = tsOrZero(c.lastSeen) || Date.now();
  if (c.online && Date.now() - ls < 110000) return { online: true, text: 'online' };
  const d = new Date(ls), now = new Date();
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return { online: false, text: 'last seen today at ' + t };
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return { online: false, text: 'last seen yesterday at ' + t };
  return { online: false, text: 'last seen ' + d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' at ' + t };
}
let bizOpenId = '', bizOpenAt = 0, bizTimer = 0;
function setHeaderStatus(chat) {
  const el = byId('chatHeaderStatus');
  el.classList.remove('typing', 'online');
  if (chat.isGroup) { el.textContent = chat.isNote ? 'Only you' : ((chat.participants || []).length + ' members'); return; }
  const bizPeer = otherParticipant(chat);
  if (bizPeer && bizPeer.accountType === 'business' && chat.id === bizOpenId && Date.now() - bizOpenAt < 2000) {
    el.textContent = 'Business Account'; el.classList.add('online');
    clearTimeout(bizTimer); bizTimer = setTimeout(() => { const ch = chats[state.currentChatId]; if (ch) setHeaderStatus(ch); }, 2050 - (Date.now() - bizOpenAt));
    return;
  }
  if (state.peerTyping[chat.id]) { el.innerHTML = 'typing<span class="tdots"><i></i><i></i><i></i></span>'; el.classList.add('typing'); return; }
  const o = otherParticipant(chat), p = presenceInfo(o);
  if (p) { el.textContent = p.text; if (p.online) el.classList.add('online'); }
  else el.textContent = 'Velo ID ' + ((o && o.veloId) || '');
}
function paintProfileStatus(chat) {
  const el = byId('profileLastSeen');
  el.classList.remove('online');
  if (chat.isGroup) { el.textContent = chat.isNote ? 'Only you can see this chat' : (chat.participants.length + ' members'); return; }
  const p = presenceInfo(otherParticipant(chat));
  if (p) { el.textContent = p.online ? 'Online' : p.text.charAt(0).toUpperCase() + p.text.slice(1); if (p.online) el.classList.add('online'); }
  else el.textContent = 'End-to-end encrypted';
}
setInterval(() => {
  const ch = chats[state.currentChatId];
  if (ch && byId('screen-chat').classList.contains('active')) setHeaderStatus(ch);
}, 30000);

// ---------- status clean-up (they disappear after 2 days) ----------
async function cleanupMyStatuses() {
  try {
    const snap = await getDocs(collection(db, 'statuses', state.me.uid, 'items'));
    const now = Date.now();
    snap.docs.forEach(d => { if (now - tsMillis(d.data().createdAt) >= STATUS_EXPIRY_MS) deleteDoc(d.ref).catch(() => {}); });
  } catch (e) {}
}

// ---------- posting to any chat (used by the scheduler) ----------
async function postMessageTo(chatId, fields, preview) {
  const chat = chats[chatId];
  if (!chat || !state.me) return false;
  const peer = !chat.isGroup ? otherParticipant(chat) : null;
  if (peer && isBlocked(peer.id)) return false;
  try {
    await addDoc(collection(db, 'chats', chatId, 'messages'), Object.assign({ from: state.me.uid, ts: serverTimestamp(), status: 'sent' }, fields));
    const updates = { lastMessage: { text: preview, ts: serverTimestamp(), from: state.me.uid } };
    (chat.participants || []).filter(p => p !== state.me.uid).forEach(uid => { updates['unreadBy.' + uid] = increment(1); });
    updateDoc(doc(db, 'chats', chatId), updates).catch((err) => console.error(err));
    return true;
  } catch (e) { console.error(e); return false; }
}

// ---------- editing sent messages ----------
function startEdit(chatId, msgId) {
  const m = findMsg(chatId, msgId);
  if (!m || m.from !== state.me.uid || m.kind) return;
  state.editing = { chatId, msgId, orig: m.text || '' };
  byId('editBannerText').textContent = m.text || '';
  byId('editBanner').classList.remove('hidden');
  const input = byId('msgInput');
  input.value = m.text || '';
  updateSendButton();
  input.focus();
}
function cancelEdit() {
  state.editing = null;
  byId('editBanner').classList.add('hidden');
  byId('msgInput').value = '';
  updateSendButton();
}
async function saveEdit(text) {
  const e = state.editing;
  if (!e) return;
  if (text === e.orig) { cancelEdit(); return; }
  try {
    await updateDoc(doc(db, 'chats', e.chatId, 'messages', e.msgId), { text, edited: true, editedAt: serverTimestamp() });
    const chat = chats[e.chatId];
    const last = chat && chat.messages[chat.messages.length - 1];
    if (last && last.id === e.msgId) updateDoc(doc(db, 'chats', e.chatId), { 'lastMessage.text': text }).catch(() => {});
    cancelEdit();
    toast('Message edited');
  } catch (err) { console.error(err); toast('Could not edit that message.'); }
}
byId('cancelEdit').addEventListener('click', cancelEdit);
byId('msgInput').addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.editing) cancelEdit(); });
byId('actEdit').addEventListener('click', () => { if (!state.longPressMsg) return; const { chatId, msgId } = state.longPressMsg; closeOpenSheet(); startEdit(chatId, msgId); });

// ---------- reply (button + swipe) ----------
function replyToMessage(chatId, msgId) {
  const msg = findMsg(chatId, msgId);
  if (!msg || msg.system) return;
  const senderName = msg.from === state.me.uid ? (state.me.name || 'You') : chatDisplayName(chats[chatId]);
  state.replyTarget = { sender: senderName, text: previewText(msg) };
  byId('replyPreviewName').textContent = 'Replying to ' + senderName;
  byId('replyPreviewText').textContent = state.replyTarget.text;
  byId('replyPreview').classList.remove('hidden');
  byId('msgInput').focus();
}
function bindSwipeReply(row) {
  const wrap = row.querySelector('.bubble-wrap');
  if (!wrap) return;
  let sx = 0, sy = 0, dx = 0, on = false, lock = false;
  const reset = () => { wrap.style.transform = ''; row.style.setProperty('--swp', 0); row.classList.remove('swiping'); };
  row.addEventListener('pointerdown', (e) => {
    if (e.target.closest && e.target.closest('.vwave, .poll-opt, button')) return;
    on = true; lock = false; dx = 0; sx = e.clientX; sy = e.clientY;
  });
  row.addEventListener('pointermove', (e) => {
    if (!on) return;
    const mx = e.clientX - sx, my = e.clientY - sy;
    if (!lock) {
      if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { on = false; return; }
      if (mx > 14 && mx > Math.abs(my) * 1.5) { lock = true; row.classList.add('swiping'); try { row.setPointerCapture(e.pointerId); } catch (x) {} }
      else return;
    }
    dx = Math.max(0, Math.min(96, mx));
    wrap.style.transform = 'translateX(' + dx + 'px)';
    row.style.setProperty('--swp', Math.min(1, dx / 64));
  });
  const end = () => {
    if (!on) return;
    on = false;
    const hit = lock && dx >= 64;
    lock = false;
    reset();
    if (hit) { if (navigator.vibrate) navigator.vibrate(10); replyToMessage(state.currentChatId, row.dataset.msg); }
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
}

// ---------- scheduled messages (stored on this device, up to 1 month ahead) ----------
const SCHED_MAX_MS = 30 * 24 * 3600 * 1000;
let schedEditId = null, schedChatId = null, schedFromComposer = false, schedBusy = false, schedSuppress = false, schedPress = null;
const schedKey = () => 'velo:sched:' + (state.me ? state.me.uid : '');
function schedLoad() { try { return JSON.parse(localStorage.getItem(schedKey()) || '[]'); } catch (e) { return []; } }
function schedStore(list) { try { localStorage.setItem(schedKey(), JSON.stringify(list)); } catch (e) {} paintSchedBar(); }
function toLocalInput(ms) { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); }
function fmtWhen(ms) { return new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); }
function paintSchedBar() {
  const bar = byId('schedBar');
  if (!state.me || !state.currentChatId) { bar.classList.add('hidden'); return; }
  const n = schedLoad().filter(x => x.chatId === state.currentChatId).length;
  bar.classList.toggle('hidden', !n);
  byId('schedCount').textContent = n + ' scheduled message' + (n === 1 ? '' : 's');
}
function openSchedule(prefill, editId, fromComposer) {
  const item = editId ? schedLoad().find(x => x.id === editId) : null;
  const chatId = item ? item.chatId : state.currentChatId;
  if (!chatId) { toast('Open a chat first'); return; }
  schedChatId = chatId; schedEditId = editId || null; schedFromComposer = !!fromComposer;
  byId('schedTitle').textContent = item ? 'Edit scheduled message' : 'Schedule message';
  byId('schedText').value = item ? item.text : (prefill || '');
  const now = Date.now(), w = byId('schedWhen');
  w.min = toLocalInput(now); w.max = toLocalInput(now + SCHED_MAX_MS);
  w.value = toLocalInput(item ? item.sendAt : now + 3600000);
  byId('schedErr').textContent = '';
  byId('schedSave').textContent = item ? 'Save changes' : 'Schedule';
  showModal('schedModal');
  setTimeout(() => byId('schedText').focus(), 80);
}
$$('#schedQuick [data-q]').forEach(b => b.addEventListener('click', () => {
  const now = new Date(); let t;
  if (b.dataset.q === 'hour') t = now.getTime() + 3600000;
  else if (b.dataset.q === 'week') t = now.getTime() + 7 * 86400000;
  else {
    const d = new Date(now); d.setSeconds(0, 0);
    if (b.dataset.q === 'tonight') { d.setHours(20, 0); if (d <= now) d.setDate(d.getDate() + 1); }
    else { d.setDate(d.getDate() + 1); d.setHours(9, 0); }
    t = d.getTime();
  }
  byId('schedWhen').value = toLocalInput(t);
  $$('#schedQuick .cw-chip').forEach(x => x.classList.toggle('on', x === b));
}));
byId('schedCancel').addEventListener('click', () => hideModal('schedModal'));
byId('schedSave').addEventListener('click', () => {
  const text = byId('schedText').value.trim();
  const when = new Date(byId('schedWhen').value).getTime();
  const err = (m) => { const e = byId('schedErr'); e.textContent = m; e.classList.remove('shake'); void e.offsetWidth; e.classList.add('shake'); };
  if (!text) return err('Type the message to send.');
  if (!isFinite(when)) return err('Pick a date and time.');
  if (when < Date.now() + 20000) return err('Pick a time in the future.');
  if (when > Date.now() + SCHED_MAX_MS + 60000) return err('You can schedule up to 1 month ahead.');
  const list = schedLoad();
  if (schedEditId) { const it = list.find(x => x.id === schedEditId); if (it) { it.text = text; it.sendAt = when; } }
  else list.push({ id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), chatId: schedChatId, text, sendAt: when });
  schedStore(list);
  if (schedFromComposer && !schedEditId) { byId('msgInput').value = ''; updateSendButton(); }
  hideModal('schedModal');
  toast('Scheduled for ' + fmtWhen(when));
});
function renderSchedList() {
  const items = schedLoad().filter(x => x.chatId === state.currentChatId).sort((a, b) => a.sendAt - b.sendAt);
  byId('schedListBody').innerHTML = items.length ? items.map(x => `
    <div class="sched-item" data-id="${x.id}">
      <div class="when">${escapeHTML(fmtWhen(x.sendAt))}</div>
      <div class="txt">${escapeHTML(x.text)}</div>
      <div class="acts"><button data-a="edit">Edit</button><button data-a="now">Send now</button><button data-a="del" class="danger">Delete</button></div>
    </div>`).join('') : '<div class="empty-state"><h3>Nothing scheduled</h3></div>';
}
byId('schedView').addEventListener('click', () => { renderSchedList(); showModal('schedListModal'); });
byId('schedListClose').addEventListener('click', () => hideModal('schedListModal'));
byId('schedListBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-a]');
  if (!btn) return;
  const id = btn.closest('.sched-item').dataset.id;
  const list = schedLoad(), it = list.find(x => x.id === id);
  if (!it) return;
  if (btn.dataset.a === 'del') { schedStore(list.filter(x => x.id !== id)); renderSchedList(); toast('Scheduled message deleted'); }
  else if (btn.dataset.a === 'edit') { hideModal('schedListModal'); openSchedule('', id, false); }
  else if (btn.dataset.a === 'now') {
    const ok = await postMessageTo(it.chatId, { text: it.text }, it.text);
    if (ok) { schedStore(schedLoad().filter(x => x.id !== id)); renderSchedList(); toast('Sent'); } else toast('Could not send — check your connection.');
  }
});
async function checkScheduled() {
  if (!state.me || schedBusy) return;
  const due = schedLoad().filter(x => x.sendAt <= Date.now());
  if (!due.length) return;
  schedBusy = true;
  try {
    for (const it of due) {
      if (!chats[it.chatId]) { schedStore(schedLoad().filter(x => x.id !== it.id)); continue; }
      if (await postMessageTo(it.chatId, { text: it.text }, it.text)) schedStore(schedLoad().filter(x => x.id !== it.id));
    }
  } finally { schedBusy = false; }
}
setInterval(checkScheduled, 15000);
byId('attachSchedule').addEventListener('click', () => { closeOpenSheet(); openSchedule(byId('msgInput').value.trim(), null, true); });

// long-press the send button to schedule; hold the mic button to record
byId('sendMsgBtn').addEventListener('click', () => {
  if (schedSuppress) { schedSuppress = false; return; }
  if (byId('msgInput').value.trim()) sendMessage();
});
const cancelSchedPress = () => { clearTimeout(schedPress); schedPress = null; };
byId('sendMsgBtn').addEventListener('pointerdown', (e) => {
  if (byId('msgInput').value.trim()) {
    if (state.editing) return;
    cancelSchedPress();
    schedPress = setTimeout(() => { schedPress = null; schedSuppress = true; if (navigator.vibrate) navigator.vibrate(15); openSchedule(byId('msgInput').value.trim(), null, true); }, 520);
    return;
  }
  e.preventDefault();
  startRecording();
});
byId('sendMsgBtn').addEventListener('pointerup', () => { cancelSchedPress(); setTimeout(() => { schedSuppress = false; }, 450); stopRecording(true); });
byId('sendMsgBtn').addEventListener('pointerleave', () => { cancelSchedPress(); stopRecording(false); });
byId('sendMsgBtn').addEventListener('pointercancel', () => { cancelSchedPress(); stopRecording(false); });

// ---------- voice notes: recorded here, stored as a base64 string in the message ----------
const REC_MAX_SEC = 120;
let rec = null, recInterval = null, recSeconds = 0;
function pickMime() {
  if (!window.MediaRecorder) return '';
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t)) || '';
}
function showRecUI(on) {
  byId('sendMsgBtn').classList.toggle('armed', on);
  byId('cinputWrap').classList.toggle('recording', on);
  byId('recIndicator').classList.toggle('hidden', !on);
  if (on) byId('recTime').textContent = '0:00';
}
function condensePeaks(peaks, n) {
  if (!peaks || peaks.length < 3) return Array.from({ length: n }, (_, i) => 28 + Math.round(46 * Math.abs(Math.sin(i * 1.7 + 0.6))));
  const out = [], step = peaks.length / n;
  for (let i = 0; i < n; i++) { let m = 0; for (let k = Math.floor(i * step); k < Math.max(Math.floor(i * step) + 1, Math.floor((i + 1) * step)); k++) m = Math.max(m, peaks[k] || 0); out.push(m); }
  const top = Math.max(...out, 1);
  return out.map(v => Math.max(14, Math.round(v / top * 100)));
}
async function startRecording() {
  if (state.recording || !state.currentChatId) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) { toast("Voice notes aren't supported in this browser."); return; }
  state.recording = true; recSeconds = 0;
  showRecUI(true);
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { state.recording = false; showRecUI(false); toast('Allow microphone access to record voice notes.'); return; }
  if (!state.recording) { stream.getTracks().forEach(t => t.stop()); showRecUI(false); return; }   // let go before the mic was ready
  const mime = pickMime();
  const recorder = new MediaRecorder(stream, Object.assign({ audioBitsPerSecond: 24000 }, mime ? { mimeType: mime } : {}));
  const r = rec = { stream, recorder, chunks: [], mime: recorder.mimeType || mime || 'audio/webm', start: Date.now(), peaks: [], send: false, chatId: state.currentChatId };
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) r.chunks.push(e.data); };
  recorder.onstop = () => finishRecording(r);
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const an = ctx.createAnalyser(); an.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(an);
    r.ctx = ctx;
    const buf = new Uint8Array(an.frequencyBinCount);
    r.meter = setInterval(() => { an.getByteTimeDomainData(buf); let m = 0; for (let i = 0; i < buf.length; i++) m = Math.max(m, Math.abs(buf[i] - 128)); r.peaks.push(Math.min(100, Math.round(m / 128 * 150))); }, 100);
  } catch (e) {}
  recorder.start(250);
  recInterval = setInterval(() => {
    recSeconds = Math.round((Date.now() - r.start) / 1000);
    byId('recTime').textContent = fmtDur(recSeconds);
    if (recSeconds >= REC_MAX_SEC) { toast('Maximum length reached — sending.'); stopRecording(true); }
  }, 250);
}
function stopRecording(send) {
  if (!state.recording) return;
  state.recording = false;
  clearInterval(recInterval);
  showRecUI(false);
  const r = rec;
  if (!r) return;   // microphone permission still pending
  rec = null;
  r.send = !!send && (Date.now() - r.start) >= 700;
  if (send && !r.send) toast('Hold the mic button to record');
  try { if (r.recorder.state !== 'inactive') r.recorder.stop(); } catch (e) {}
  r.stream.getTracks().forEach(t => t.stop());
  clearInterval(r.meter);
  try { if (r.ctx) r.ctx.close(); } catch (e) {}
}
function finishRecording(r) {
  if (!r.send || !r.chunks.length) return;
  const blob = new Blob(r.chunks, { type: r.mime });
  const dur = Math.max(1, Math.round((Date.now() - r.start) / 1000));
  if (blob.size > 640 * 1024) { toast('That voice note is too long — keep it under about 2 minutes.'); return; }
  const fr = new FileReader();
  fr.onload = async () => {
    if (state.currentChatId !== r.chatId) return;
    await sendRichMessage({ kind: 'voice', audio: fr.result, mime: r.mime, duration: dur, wave: condensePeaks(r.peaks, 36), text: '' }, '🎤 Voice message (' + fmtDur(dur) + ')');
  };
  fr.readAsDataURL(blob);
}
let vplay = null, vSpeed = 1;
function voiceHTML(m) {
  const wave = (Array.isArray(m.wave) && m.wave.length) ? m.wave : condensePeaks([], 36);
  const bars = wave.map(v => `<i style="height:${Math.max(14, Math.min(100, Number(v) || 14))}%"></i>`).join('');
  return `<div class="vmsg${m.audio ? '' : ' nodata'}" data-vm="${m.id}" data-dur="${Number(m.duration) || 0}"><button class="vp" aria-label="Play voice message"><svg class="pl" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7Z"/></svg><svg class="pa" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/></svg></button><div class="vwave">${bars}</div><div class="vside"><span class="vtime">${fmtDur(m.duration || 0)}</span><button class="vspd" aria-label="Playback speed">1x</button></div></div>`;
}
function paintVoice() {
  $$('#threadBody .vmsg').forEach(el => {
    const mine = vplay && vplay.id === el.dataset.vm;
    const dur = Number(el.dataset.dur) || 1;
    const pos = mine ? vplay.audio.currentTime : 0;
    const frac = mine ? Math.min(1, pos / dur) : 0;
    const bars = el.querySelectorAll('.vwave i'), k = Math.floor(frac * bars.length);
    el.classList.toggle('playing', !!(mine && !vplay.audio.paused));
    bars.forEach((b, i) => { b.classList.toggle('on', i < k); b.classList.toggle('cur', !!mine && i === k); });
    el.querySelector('.vtime').textContent = (mine && pos > 0.2) ? fmtDur(pos) : fmtDur(Number(el.dataset.dur) || 0);
    el.querySelector('.vspd').textContent = vSpeed + 'x';
  });
}
function toggleVoice(id, seekFrac) {
  const chat = chats[state.currentChatId], msg = chat && chat.messages.find(x => x.id === id);
  if (!msg || !msg.audio || !/^data:audio\//i.test(msg.audio)) { toast('This voice note has no audio.'); return; }
  if (vplay && vplay.id === id) {
    if (seekFrac != null) vplay.audio.currentTime = seekFrac * (Number(msg.duration) || 1);
    else if (vplay.audio.paused) vplay.audio.play().catch(() => {}); else vplay.audio.pause();
    paintVoice(); return;
  }
  if (vplay) vplay.audio.pause();
  const a = new Audio(msg.audio);
  a.playbackRate = vSpeed;
  vplay = { id, audio: a };
  a.addEventListener('timeupdate', paintVoice);
  a.addEventListener('play', paintVoice);
  a.addEventListener('pause', paintVoice);
  a.addEventListener('ended', () => { vplay = null; paintVoice(); });
  if (seekFrac != null) a.addEventListener('loadedmetadata', () => { a.currentTime = seekFrac * (Number(msg.duration) || 1); }, { once: true });
  a.play().catch(() => toast("Couldn't play that voice note."));
  paintVoice();
}

// ---------- full-screen photo viewer (zoom + save) ----------
const iv = { s: 1, x: 0, y: 0, pts: new Map(), d0: 0, s0: 1, drag: null, lastTap: 0 };
const ivApply = () => { byId('ivImg').style.transform = 'translate(' + iv.x + 'px,' + iv.y + 'px) scale(' + iv.s + ')'; };
function openImgViewer(src, title, opts = {}) {
  if (!/^(data:image\/|blob:)/i.test(src || '')) return;
  byId('imgViewer').classList.toggle('avatar-mode', !!opts.avatar);
  byId('ivSave').classList.toggle('hidden', opts.canSave === false);
  byId('ivShare').classList.toggle('hidden', opts.canSave === false);
  iv.s = 1; iv.x = iv.y = 0; iv.pts.clear();
  byId('ivImg').src = src;
  byId('ivTitle').textContent = title || 'Photo';
  ivApply();
  byId('imgViewer').classList.remove('hidden');
}
function closeImgViewer() { byId('imgViewer').classList.add('hidden'); byId('ivImg').removeAttribute('src'); }
async function ivBlob() { const src = byId('ivImg').getAttribute('src'); if (!src) throw new Error('no image'); const r = await fetch(src); return r.blob(); }
byId('ivClose').addEventListener('click', closeImgViewer);
byId('ivSave').addEventListener('click', async () => {
  try {
    const blob = await ivBlob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'velo-' + Date.now() + '.' + (/png/.test(blob.type) ? 'png' : 'jpg');
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Photo saved — check your Downloads / Gallery');
  } catch (e) { console.error(e); toast('Could not save that photo.'); }
});
byId('ivShare').addEventListener('click', async () => {
  try {
    const blob = await ivBlob();
    const file = new File([blob], 'velo-' + Date.now() + '.' + (/png/.test(blob.type) ? 'png' : 'jpg'), { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
    else toast('Sharing is not supported here — use Save.');
  } catch (e) { if (e && e.name !== 'AbortError') toast('Could not share that photo.'); }
});
(function bindViewerGestures() {
  const st = byId('ivStage');
  st.addEventListener('pointerdown', (e) => {
    st.setPointerCapture && st.setPointerCapture(e.pointerId);
    iv.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (iv.pts.size === 1) {
      iv.drag = { x: e.clientX, y: e.clientY, ox: iv.x, oy: iv.y };
      const now = Date.now();
      if (now - iv.lastTap < 280) { iv.s = iv.s > 1.2 ? 1 : 2.5; if (iv.s === 1) iv.x = iv.y = 0; ivApply(); }
      iv.lastTap = now;
    } else if (iv.pts.size === 2) {
      const [p, q] = [...iv.pts.values()]; iv.d0 = Math.hypot(p.x - q.x, p.y - q.y) || 1; iv.s0 = iv.s;
    }
  });
  st.addEventListener('pointermove', (e) => {
    if (!iv.pts.has(e.pointerId)) return;
    iv.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (iv.pts.size === 2) {
      const [p, q] = [...iv.pts.values()];
      iv.s = Math.max(1, Math.min(6, iv.s0 * Math.hypot(p.x - q.x, p.y - q.y) / iv.d0)); ivApply();
    } else if (iv.drag && iv.s > 1) {
      iv.x = iv.drag.ox + (e.clientX - iv.drag.x); iv.y = iv.drag.oy + (e.clientY - iv.drag.y); ivApply();
    }
  });
  const up = (e) => { iv.pts.delete(e.pointerId); if (iv.pts.size === 0) { iv.drag = null; if (iv.s <= 1.02) { iv.s = 1; iv.x = iv.y = 0; ivApply(); } } };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', (e) => { e.preventDefault(); iv.s = Math.max(1, Math.min(6, iv.s * (e.deltaY < 0 ? 1.15 : 0.87))); if (iv.s === 1) iv.x = iv.y = 0; ivApply(); }, { passive: false });
})();
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !byId('imgViewer').classList.contains('hidden')) closeImgViewer(); });

// thread hooks (called after every render)
function bindThreadExtras() {
  $$('#threadBody .bubble-row[data-msg]').filter(veloOnce('sw')).forEach(bindSwipeReply);
  $$('#threadBody .quote').filter(veloOnce('qt')).forEach(q => q.addEventListener('click', (e) => { e.stopPropagation(); jumpToReplied(q); }));
  $$('#threadBody .img-bubble img').filter(veloOnce('im')).forEach(img => img.addEventListener('click', () => openImgViewer(img.src, 'Photo')));
  $$('#threadBody .vmsg').filter(veloOnce('vm')).forEach(el => {
    el.querySelector('.vp').addEventListener('click', (e) => { e.stopPropagation(); toggleVoice(el.dataset.vm); });
    el.querySelector('.vspd').addEventListener('click', (e) => { e.stopPropagation(); vSpeed = vSpeed === 1 ? 1.5 : (vSpeed === 1.5 ? 2 : 1); if (vplay) vplay.audio.playbackRate = vSpeed; paintVoice(); });
    const w = el.querySelector('.vwave');
    w.addEventListener('pointerdown', (e) => { e.stopPropagation(); const r = w.getBoundingClientRect(); toggleVoice(el.dataset.vm, Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))); });
  });
  paintVoice();
}

// ---------- chat wallpapers ----------
const WALLS = [{ k: 'aurora', n: 'Aurora' }, { k: 'stars', n: 'Night sky' }, { k: 'waves', n: 'Waves' }, { k: 'bubbles', n: 'Bubbles' }, { k: 'plain', n: 'Plain' }];
const WALL_NAMES = { aurora: 'Aurora (default)', stars: 'Night sky', waves: 'Waves', bubbles: 'Bubbles', plain: 'Plain', custom: 'Custom photo' };
function wallLayers(k) {
  if (k === 'aurora' || k === 'waves') return '<i></i><i></i><i></i>';
  if (k === 'stars') {
    let s = '';
    for (let i = 0; i < 30; i++) s += `<i class="s" style="left:${(i * 37 + 11) % 100}%;top:${(i * 53 + 7) % 100}%;--s:${1 + ((i * 7) % 3)}px;animation-delay:${(i % 9) * 0.35}s;animation-duration:${(2.4 + (i % 5) * 0.6).toFixed(1)}s"></i>`;
    return s + '<i class="sh"></i>';
  }
  if (k === 'bubbles') {
    let s = '';
    for (let i = 0; i < 14; i++) s += `<i class="b" style="left:${(i * 29 + 6) % 96}%;--sz:${14 + ((i * 11) % 26)}px;--d:${9 + ((i * 5) % 9)}s;--dl:-${(i * 3) % 10}s;--dx:${(i % 2 ? 1 : -1) * (12 + (i * 7) % 30)}px"></i>`;
    return s;
  }
  return '';
}
const wallAll = () => localStorage.getItem('velo:wall:all') || 'aurora';
const wallFor = (chatId) => (chatId && localStorage.getItem('velo:wall:chat:' + chatId)) || wallAll();
const wallImg = (scope) => { const v = localStorage.getItem('velo:wallImg:' + scope) || ''; return /^data:image\//.test(v) ? v : ''; };
function paintWall(el, key, img) {
  el.dataset.wall = key;
  el.innerHTML = wallLayers(key);
  el.style.backgroundImage = (key === 'custom' && img) ? 'url("' + img + '")' : '';
}
function applyWallpaper(chatId) {
  const key = wallFor(chatId), el = byId('chatWall');
  if (key === 'custom') {
    const own = chatId && localStorage.getItem('velo:wall:chat:' + chatId) === 'custom';
    const img = own ? wallImg('chat:' + chatId) : wallImg('all');
    if (!img) { paintWall(el, 'aurora'); return; }
    paintWall(el, 'custom', img); return;
  }
  paintWall(el, key);
}
const wm = { scope: 'all', chatId: null };
const wmScopeKey = () => (wm.scope === 'chat' && wm.chatId) ? 'chat:' + wm.chatId : 'all';
const wmCurrent = () => (wm.scope === 'chat' && wm.chatId) ? wallFor(wm.chatId) : wallAll();
function renderWallGrid() {
  const cur = wmCurrent();
  const tiles = WALLS.map(w => ({ k: w.k, n: w.n }));
  if (wallImg(wmScopeKey())) tiles.push({ k: 'custom', n: 'My photo' });
  const check = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L19 7"/></svg>';
  byId('wallGrid').innerHTML = tiles.map(t => `<button class="wall-tile ${cur === t.k ? 'on' : ''}" data-k="${t.k}"><div class="chat-wall" data-wall="${t.k}"${t.k === 'custom' ? ` style="background-image:url('${wallImg(wmScopeKey())}')"` : ''}>${wallLayers(t.k)}</div><span class="lbl">${t.n}</span><span class="tick">${check}</span></button>`).join('');
  $$('#wallGrid .wall-tile').forEach(b => b.addEventListener('click', () => setWall(b.dataset.k)));
  byId('wallUseDefault').classList.toggle('hidden', !(wm.scope === 'chat' && wm.chatId && localStorage.getItem('velo:wall:chat:' + wm.chatId)));
}
function setWall(k) {
  if (wm.scope === 'chat' && wm.chatId) localStorage.setItem('velo:wall:chat:' + wm.chatId, k); else localStorage.setItem('velo:wall:all', k);
  applyWallpaper(state.currentChatId);
  renderWallGrid();
  byId('wallCurrent').textContent = WALL_NAMES[wallAll()] || 'Aurora (default)';
}
function openWallModal(chatId) {
  wm.chatId = chatId || null;
  wm.scope = (chatId && localStorage.getItem('velo:wall:chat:' + chatId)) ? 'chat' : 'all';
  byId('wallScope').classList.toggle('hidden', !chatId);
  $$('#wallScope button').forEach(b => b.classList.toggle('active', b.dataset.scope === wm.scope));
  renderWallGrid();
  showModal('wallModal');
}
$$('#wallScope button').forEach(b => b.addEventListener('click', () => {
  wm.scope = b.dataset.scope;
  $$('#wallScope button').forEach(x => x.classList.toggle('active', x === b));
  renderWallGrid();
}));
byId('openWallpaper').addEventListener('click', () => openWallModal(null));
byId('profileWallpaper').addEventListener('click', () => openWallModal(state.currentProfileId));
byId('wallClose').addEventListener('click', () => hideModal('wallModal'));
byId('wallUseDefault').addEventListener('click', () => { localStorage.removeItem('velo:wall:chat:' + wm.chatId); wm.scope = 'all'; $$('#wallScope button').forEach(b => b.classList.toggle('active', b.dataset.scope === 'all')); applyWallpaper(state.currentChatId); renderWallGrid(); toast('This chat now uses your default wallpaper'); });
byId('wallGallery').addEventListener('click', () => byId('wallFileInput').click());
byId('wallFileInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!/^image\//.test(f.type)) { toast('Please choose an image'); return; }
  const url = await openCropper(f, { aspect: 9 / 16, outW: 720, outH: 1280, circle: false, quality: 0.8, title: 'Crop wallpaper' });
  if (!url) return;
  try { localStorage.setItem('velo:wallImg:' + wmScopeKey(), url); }
  catch (err) { toast("That image is too big to store on this device — try a smaller one."); return; }
  setWall('custom');
  toast('Wallpaper set');
});
byId('wallCurrent').textContent = WALL_NAMES[wallAll()] || 'Aurora (default)';

// ---------- crop & adjust ----------
const cr = { img: null, rot: 0, zoom: 1, ox: 0, oy: 0, W: 300, H: 300, opts: null, resolve: null, pts: new Map(), drag: null, d0: 1, z0: 1 };
function crDims() { return (cr.rot % 180) ? { rw: cr.img.h, rh: cr.img.w } : { rw: cr.img.w, rh: cr.img.h }; }
function crBase() { const { rw, rh } = crDims(); return Math.max(cr.W / rw, cr.H / rh); }
function crClamp() {
  const { rw, rh } = crDims(), s = crBase() * cr.zoom;
  const mx = Math.max(0, (rw * s - cr.W) / 2), my = Math.max(0, (rh * s - cr.H) / 2);
  cr.ox = Math.max(-mx, Math.min(mx, cr.ox)); cr.oy = Math.max(-my, Math.min(my, cr.oy));
}
function crDraw(ctx, W, H, k) {
  ctx.save();
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const s = crBase() * cr.zoom * k;
  ctx.translate(W / 2 + cr.ox * k, H / 2 + cr.oy * k);
  ctx.rotate(cr.rot * Math.PI / 180);
  ctx.scale(s, s);
  ctx.drawImage(cr.img.el, -cr.img.w / 2, -cr.img.h / 2);
  ctx.restore();
}
function crRender() {
  if (!cr.img) return;
  crClamp();
  const cv = byId('cropCanvas');
  crDraw(cv.getContext('2d'), cv.width, cv.height, 1);
  cv.style.filter = 'brightness(' + (1 + Number(byId('cropBright').value) / 100) + ') contrast(' + (1 + Number(byId('cropContrast').value) / 100) + ')';
}
function crExport() {
  const o = cr.opts, cv = document.createElement('canvas');
  cv.width = o.outW; cv.height = o.outH;
  const ctx = cv.getContext('2d');
  crDraw(ctx, o.outW, o.outH, o.outW / cr.W);
  const b = 1 + Number(byId('cropBright').value) / 100, c = 1 + Number(byId('cropContrast').value) / 100;
  if (b !== 1 || c !== 1) {
    const im = ctx.getImageData(0, 0, o.outW, o.outH), d = im.data;
    for (let i = 0; i < d.length; i += 4) for (let j = 0; j < 3; j++) { let v = (d[i + j] * b - 128) * c + 128; d[i + j] = v < 0 ? 0 : (v > 255 ? 255 : v); }
    ctx.putImageData(im, 0, 0);
  }
  return cv.toDataURL('image/jpeg', o.quality || 0.82);
}
async function openCropper(file, opts) {
  let img;
  try { const bmp = await loadBitmap(file); img = { el: bmp, w: bmp.width || bmp.naturalWidth, h: bmp.height || bmp.naturalHeight }; if (!img.w || !img.h) throw new Error('decode'); }
  catch (e) { toast("Couldn't read that image — try a JPG or PNG."); return null; }
  return new Promise((resolve) => {
    cr.img = img; cr.rot = 0; cr.zoom = 1; cr.ox = cr.oy = 0; cr.opts = opts; cr.resolve = resolve; cr.pts.clear();
    const maxW = Math.min(300, window.innerWidth - 90), maxH = Math.min(360, window.innerHeight * 0.42);
    let W = maxW, H = W / opts.aspect;
    if (H > maxH) { H = maxH; W = H * opts.aspect; }
    cr.W = Math.round(W); cr.H = Math.round(H);
    const stage = byId('cropStage'), cv = byId('cropCanvas');
    stage.style.width = cr.W + 'px'; stage.style.height = cr.H + 'px'; cv.width = cr.W; cv.height = cr.H;
    byId('cropMask').className = 'crop-mask ' + (opts.circle ? 'circle' : 'grid');
    byId('cropTitle').textContent = opts.title || 'Crop photo';
    byId('cropZoom').value = 1; byId('cropBright').value = 0; byId('cropContrast').value = 0;
    showModal('cropModal');
    crRender();
  });
}
function crClose(result) { hideModal('cropModal'); const r = cr.resolve; cr.resolve = null; cr.img = null; if (r) r(result); }
byId('cropZoom').addEventListener('input', (e) => { cr.zoom = Number(e.target.value); crRender(); });
byId('cropBright').addEventListener('input', crRender);
byId('cropContrast').addEventListener('input', crRender);
byId('cropRotate').addEventListener('click', () => { cr.rot = (cr.rot + 90) % 360; cr.ox = cr.oy = 0; crRender(); });
byId('cropReset').addEventListener('click', () => { cr.rot = 0; cr.zoom = 1; cr.ox = cr.oy = 0; byId('cropZoom').value = 1; byId('cropBright').value = 0; byId('cropContrast').value = 0; crRender(); });
byId('cropCancel').addEventListener('click', () => crClose(null));
byId('cropDone').addEventListener('click', () => { try { crClose(crExport()); } catch (e) { console.error(e); toast('Could not crop that image.'); crClose(null); } });
(function bindCropGestures() {
  const st = byId('cropStage');
  st.addEventListener('pointerdown', (e) => {
    try { st.setPointerCapture(e.pointerId); } catch (x) {}
    cr.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (cr.pts.size === 1) cr.drag = { x: e.clientX, y: e.clientY, ox: cr.ox, oy: cr.oy };
    else if (cr.pts.size === 2) { const [p, q] = [...cr.pts.values()]; cr.d0 = Math.hypot(p.x - q.x, p.y - q.y) || 1; cr.z0 = cr.zoom; }
  });
  st.addEventListener('pointermove', (e) => {
    if (!cr.pts.has(e.pointerId) || !cr.img) return;
    cr.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (cr.pts.size === 2) {
      const [p, q] = [...cr.pts.values()];
      cr.zoom = Math.max(1, Math.min(4, cr.z0 * Math.hypot(p.x - q.x, p.y - q.y) / cr.d0)); byId('cropZoom').value = cr.zoom;
    } else if (cr.drag) { cr.ox = cr.drag.ox + (e.clientX - cr.drag.x); cr.oy = cr.drag.oy + (e.clientY - cr.drag.y); }
    crRender();
  });
  const up = (e) => { cr.pts.delete(e.pointerId); if (!cr.pts.size) cr.drag = null; };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', (e) => { e.preventDefault(); cr.zoom = Math.max(1, Math.min(4, cr.zoom * (e.deltaY < 0 ? 1.08 : 0.93))); byId('cropZoom').value = cr.zoom; crRender(); }, { passive: false });
})();


// =====================================================================
// v6 — avatar viewer, Enter = Send, paste images, drafts, link previews,
//      emoji picker, reply-jump, edit name/phone, support link, text styles
// =====================================================================
const draftKey = (chatId) => 'velo:draft:' + (state.me ? state.me.uid : '') + ':' + chatId;
function draftOf(chatId) { try { return localStorage.getItem(draftKey(chatId)) || ''; } catch (e) { return ''; } }
let draftTimer = null;
function writeDraft(chatId, val) {
  if (!chatId || !state.me) return;
  const had = !!draftOf(chatId);
  try { if (val && val.trim()) localStorage.setItem(draftKey(chatId), val); else localStorage.removeItem(draftKey(chatId)); } catch (e) {}
  if (had !== !!(val && val.trim())) renderChatList(byId('chatSearch').value);
}
function scheduleDraftSave() {
  if (state.editing || !state.currentChatId) return;
  const cid = state.currentChatId, val = byId('msgInput').value;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => writeDraft(cid, val), 250);
}
function flushDraft() {
  clearTimeout(draftTimer);
  if (state.currentChatId && !state.editing) writeDraft(state.currentChatId, byId('msgInput').value);
}
window.addEventListener('pagehide', flushDraft);

// ---------- composer: auto-grow, Enter = Send ----------
function autosizeComposer() {
  const el = byId('msgInput');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}
const enterSends = () => localStorage.getItem('velo:enterSend') === '1';
function applyEnterHint() { byId('msgInput').setAttribute('enterkeyhint', enterSends() ? 'send' : 'enter'); }
applyEnterHint();
byId('msgInput').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (enterSends() && !e.shiftKey) {
    e.preventDefault();
    if (byId('msgInput').value.trim()) sendMessage();
  }
});
byId('toggleEnterSend').addEventListener('change', () => { localStorage.setItem('velo:enterSend', byId('toggleEnterSend').checked ? '1' : '0'); applyEnterHint(); });
byId('toggleEnterSend').checked = enterSends();

// ---------- paste a screenshot / image into the chat ----------
let pasteFile = null, pasteUrl = null;
function imagesFromClipboardData(cd) {
  const out = [];
  if (!cd) return out;
  if (cd.files && cd.files.length) out.push(...[...cd.files].filter(f => /^image\//.test(f.type)));
  if (!out.length && cd.items) for (const it of [...cd.items]) { if (it.kind === 'file' && /^image\//.test(it.type)) { const f = it.getAsFile(); if (f) out.push(f); } }
  return out;
}
function openPastePreview(img) {
  if (!state.currentChatId) { toast('Open a chat first'); return; }
  pasteFile = img;
  if (pasteUrl) URL.revokeObjectURL(pasteUrl);
  pasteUrl = URL.createObjectURL(img);
  byId('pastePreview').innerHTML = '<img src="' + pasteUrl + '" alt="">';
  byId('pasteCaption').value = byId('msgInput').value.trim();
  showModal('pasteModal');
  setTimeout(() => byId('pasteCaption').focus(), 80);
}
// 1) Ctrl+V / Paste while the message box is focused
byId('msgInput').addEventListener('paste', (e) => {
  const imgs = imagesFromClipboardData(e.clipboardData);
  if (!imgs.length) return;
  e.preventDefault();
  openPastePreview(imgs[0]);
});
// 2) Ctrl+V anywhere in an open chat (no need to click the box first)
document.addEventListener('paste', (e) => {
  if (e.defaultPrevented) return;
  if (!state.currentChatId || !byId('screen-chat').classList.contains('active')) return;
  if (document.querySelector('.modal-wrap.show')) return;
  const t = e.target;
  if (t && t.matches && t.matches('input, textarea') && t.id !== 'msgInput') return;
  const imgs = imagesFromClipboardData(e.clipboardData);
  if (!imgs.length) return;
  e.preventDefault();
  openPastePreview(imgs[0]);
});
// 3) "Paste image from clipboard" in the + menu — the way in on phones (they can't paste pictures into a text box)
byId('attachPasteImg').addEventListener('click', async () => {
  closeOpenSheet();
  if (!navigator.clipboard || !navigator.clipboard.read) { toast("This browser can't read pictures from the clipboard — use Photo instead (or press Ctrl+V on a computer)."); return; }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find(t => /^image\//.test(t));
      if (type) { const blob = await item.getType(type); openPastePreview(new File([blob], 'pasted.' + (type.split('/')[1] || 'png'), { type })); return; }
    }
    toast('No picture on the clipboard — copy an image or take a screenshot first.');
  } catch (err) {
    toast(err && err.name === 'NotAllowedError' ? 'Allow clipboard access when your browser asks, then try again.' : "Couldn't read the clipboard.");
  }
});
// 4) drag a picture onto the chat (computer)
(function bindDrop() {
  const scr = byId('screen-chat');
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  scr.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); scr.classList.add('drop-hot'); } });
  scr.addEventListener('dragleave', (e) => { if (e.target === scr) scr.classList.remove('drop-hot'); });
  scr.addEventListener('drop', (e) => {
    scr.classList.remove('drop-hot');
    if (!hasFiles(e)) return;
    e.preventDefault();
    const img = [...(e.dataTransfer.files || [])].find(f => /^image\//.test(f.type));
    if (img) openPastePreview(img); else toast('Only pictures can be dropped here.');
  });
})();
function closePaste() { hideModal('pasteModal'); if (pasteUrl) { URL.revokeObjectURL(pasteUrl); pasteUrl = null; } pasteFile = null; byId('pastePreview').innerHTML = ''; }
byId('pasteCancel').addEventListener('click', closePaste);
byId('pasteCaption').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('pasteSend').click(); });
byId('pasteSend').addEventListener('click', async () => {
  if (!pasteFile) return;
  setBtnLoading(byId('pasteSend'), true);
  try {
    let dataUrl = await compressImageToDataURL(pasteFile, 1100, 0.72);
    if (dataUrl.length > 850 * 1024) dataUrl = await compressImageToDataURL(pasteFile, 800, 0.55);
    if (dataUrl.length > 900 * 1024) { toast('That image is too large — try a smaller screenshot.'); return; }
    const cap = byId('pasteCaption').value.trim();
    if (await sendRichMessage({ kind: 'image', imgSrc: dataUrl, text: cap }, '📷 Photo' + (cap ? ': ' + cap : ''))) {
      if (cap && cap === byId('msgInput').value.trim()) { byId('msgInput').value = ''; updateSendButton(); }
      closePaste();
    }
  } catch (err) { console.error(err); toast("Couldn't read that image."); }
  finally { setBtnLoading(byId('pasteSend'), false); }
});

// ---------- profile pictures: tap to view, pinch / double-tap / wheel to zoom ----------
const AV_COLORS = [['#3fbf6e', '#1d7a43'], ['#f0b13f', '#a8680e'], ['#ee6c8a', '#a8284a'], ['#4cc9e0', '#1b7f96'], ['#35c2b8', '#177a73'], ['#9a6bff', '#5a34b5'], ['#ff8a5c', '#b8481f'], ['#5b9bff', '#2349b8']];
function avatarPlaceholderSrc(id, label) {
  let h = 0; const s = String(id || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const [c1, c2] = AV_COLORS[h % AV_COLORS.length];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + c1 + '"/><stop offset="1" stop-color="' + c2 + '"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><text x="200" y="205" font-family="Arial,Helvetica,sans-serif" font-size="150" font-weight="700" fill="#fff" text-anchor="middle" dominant-baseline="central">' + escapeHTML(label) + '</text></svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
function openAvatarViewer(chatId) {
  const chat = chats[chatId]; if (!chat) return;
  const title = chatDisplayName(chat), photo = photoById(chatId);
  if (/^data:image\//i.test(photo || '')) openImgViewer(photo, title, { avatar: true, canSave: true });
  else openImgViewer(avatarPlaceholderSrc(chatId, initials(title)), title, { avatar: true, canSave: false });
}
function chatRowTap(e, chatId) {
  if (e && e.target && e.target.closest && e.target.closest('.avatar')) openAvatarViewer(chatId); else openChat(chatId);
}
byId('chatHeaderAvatar').addEventListener('click', () => openAvatarViewer(state.currentChatId));
byId('profileAvatar').addEventListener('click', () => openAvatarViewer(state.currentProfileId));

// ---------- text styles + links ----------
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
function safeHttp(u) { try { const x = new URL(String(u || '')); return (x.protocol === 'http:' || x.protocol === 'https:') ? x.href : ''; } catch (e) { return ''; } }
function ytId(u) {
  try {
    const x = new URL(u), h = x.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (h === 'youtu.be') return x.pathname.slice(1).split('/')[0];
    if (h === 'youtube.com') { if (x.pathname === '/watch') return x.searchParams.get('v') || ''; const m = /^\/(shorts|embed|live|v)\/([\w-]{6,})/.exec(x.pathname); if (m) return m[2]; }
  } catch (e) {}
  return '';
}
function formatMessageHTML(text) {
  const links = [];
  let s = escapeHTML(text).replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/gi, (m) => {
    let url = m, tail = '';
    const t = /[.,;:!?)\]}'"]+$/.exec(url); if (t) { tail = t[0]; url = url.slice(0, -tail.length); }
    const href = url.replace(/&amp;/g, '&');
    const safe = safeHttp(/^www\./i.test(href) ? 'https://' + href : href);
    if (!safe) return m;
    links.push('<a class="lnk" href="' + escapeHTML(safe) + '" target="_blank" rel="noopener noreferrer">' + url + '</a>');
    return '\u0001' + (links.length - 1) + '\u0001' + tail;
  });
  const wrap = (re, open, close) => { s = s.replace(re, (m, a) => open + a + close); };
  wrap(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, '<b>', '</b>');          // **bold**
  wrap(/--(\S(?:[^\n]*?\S)?)--/g, '<s>', '</s>');              // --strikethrough--
  wrap(/\/\/(\S(?:[^\n]*?\S)?)\/\//g, '<mark class="hl">', '</mark>');   // //highlight//
  wrap(/##(\S(?:[^\n]*?\S)?)##/g, '<i>', '</i>');              // ##italic##
  s = s.replace(/(^|[\s(])\*(\S(?:[^\n*]*?\S)?)\*(?=$|[\s.,!?)])/g, (m, pre, a) => pre + '<b>' + a + '</b>');   // *bold* still works
  s = s.replace(/\u0001(\d+)\u0001/g, (m, i) => links[Number(i)]);
  return '<span class="mtext">' + s + '</span>';
}
function linkCardHTML(l) {
  if (!l) return '';
  const url = safeHttp(l.url); if (!url) return '';
  const img = safeHttp(l.img), icon = safeHttp(l.icon), yt = ytId(url);
  return '<a class="lcard' + (img ? ' has-img' : '') + '" href="' + escapeHTML(url) + '" target="_blank" rel="noopener noreferrer">'
    + (img ? '<div class="lc-img"><img src="' + escapeHTML(img) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' + (yt ? '<span class="lc-play">▶</span>' : '') + '</div>' : '')
    + '<div class="lc-body"><div class="lc-site">' + (icon ? '<img src="' + escapeHTML(icon) + '" alt="" referrerpolicy="no-referrer">' : '') + '<span>' + escapeHTML(l.site || hostOf(url)) + '</span></div>'
    + (l.title ? '<div class="lc-title">' + escapeHTML(l.title) + '</div>' : '') + (l.desc ? '<div class="lc-desc">' + escapeHTML(l.desc) + '</div>' : '') + '</div></a>';
}

// ---------- link preview while typing ----------
const lp = { url: '', card: null, dismissed: '', timer: null, cache: new Map() };
function firstUrl(text) {
  const m = /(?:https?:\/\/|www\.)[^\s<>"']+/i.exec(text || ''); if (!m) return '';
  let u = m[0].replace(/[.,;:!?)\]}]+$/, ''); if (/^www\./i.test(u)) u = 'https://' + u;
  return /^https?:\/\/[^\/\s]+\.[a-z]{2,}/i.test(u) ? u : '';
}
function basicCard(url) {
  const host = hostOf(url), yt = ytId(url);
  return { url, site: yt ? 'YouTube' : host, title: '', desc: url, img: yt ? 'https://i.ytimg.com/vi/' + yt + '/hqdefault.jpg' : '', icon: 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(host) + '&sz=64', loading: true };
}
function paintLinkPreview() {
  const box = byId('linkPreview'), c = lp.card;
  if (!c) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const img = safeHttp(c.img), icon = safeHttp(c.icon), yt = ytId(c.url);
  box.innerHTML = (img ? '<div class="lp-img"><img src="' + escapeHTML(img) + '" alt="" referrerpolicy="no-referrer">' + (yt ? '<span class="lc-play">▶</span>' : '') + '</div>' : '')
    + '<div class="lp-body"><div class="lp-site">' + (icon ? '<img src="' + escapeHTML(icon) + '" alt="" referrerpolicy="no-referrer">' : '') + '<span>' + escapeHTML(c.site || hostOf(c.url)) + '</span></div>'
    + '<div class="lp-title">' + escapeHTML(c.title || (c.loading ? 'Loading preview…' : hostOf(c.url))) + '</div>'
    + (c.desc ? '<div class="lp-desc">' + escapeHTML(c.desc) + '</div>' : '') + '</div>'
    + '<button class="lp-x" id="lpClose" aria-label="Remove preview">&times;</button>';
  box.classList.remove('hidden');
  byId('lpClose').addEventListener('click', () => { lp.dismissed = lp.url; hideLinkPreview(); });
}
function hideLinkPreview() { clearTimeout(lp.timer); lp.card = null; lp.url = ''; paintLinkPreview(); }
async function fetchLinkPreview(url) {
  if (lp.cache.has(url)) return lp.cache.get(url);
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(veloApiUrl('/api/link-preview'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken }, body: JSON.stringify({ url }) });
  if (!res.ok) throw new Error('preview ' + res.status);
  const data = await res.json(); lp.cache.set(url, data); return data;
}
async function runLinkPreview(url) {
  lp.url = url; lp.card = basicCard(url); paintLinkPreview();
  try {
    const d = await fetchLinkPreview(url);
    if (lp.url !== url) return;
    lp.card = { url, site: d.site || hostOf(url), title: d.title || '', desc: d.desc || '', img: d.img || lp.card.img, icon: d.icon || lp.card.icon };
  } catch (e) { if (lp.url !== url) return; lp.card = Object.assign({}, lp.card, { loading: false, title: lp.card.title || hostOf(url) }); }
  paintLinkPreview();
}
function scheduleLinkPreview() {
  clearTimeout(lp.timer);
  const url = firstUrl(byId('msgInput').value);
  if (!url) { if (lp.card) hideLinkPreview(); lp.dismissed = ''; return; }
  if (url === lp.dismissed || url === lp.url) return;
  lp.timer = setTimeout(() => runLinkPreview(url), 700);   // when you pause after typing a link
}
function linkForSend(text) {
  const url = firstUrl(text), c = lp.card;
  if (!c || !url || c.url !== url) return null;
  const cut = (s, n) => String(s || '').slice(0, n);
  return { url: cut(c.url, 500), title: cut(c.title, 200), desc: cut(c.desc === c.url ? '' : c.desc, 300), img: cut(safeHttp(c.img), 500), icon: cut(safeHttp(c.icon), 500), site: cut(c.site, 80) };
}
byId('msgInput').addEventListener('input', () => { autosizeComposer(); scheduleDraftSave(); scheduleLinkPreview(); closeEmoji(); });

// ---------- emoji picker ----------
const EMOJI = {
  '😀': '😀 😃 😄 😁 😆 😅 😂 🤣 🥲 ☺️ 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥸 🤩 🥳 😏 😒 😞 😔 😟 😕 🙁 ☹️ 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 😈 👿 💀 ☠️ 💩 🤡 👻 👽 🤖',
  '👍': '👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🤝 🙏 ✍️ 💪 🙌 👏 🤲 🫶 🫡 💅 👀 👁️ 👂 👃 🧠 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🙋 🙆 🙅 🤷 🤦 💁 🙇 🤳 💃 🕺 🚶 🏃 🧘',
  '❤️': '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 🔥 ✨ ⭐ 🌟 💫 ⚡ 💥 💯 ✅ ❌ ❓ ❗ ⚠️ 🔔 🎉 🎊 🎁 🏆 🥇 🥈 🥉 ➕ ➖ ➡️ ⬅️ ⬆️ ⬇️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪',
  '🐶': '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐜 🐢 🐍 🦎 🐙 🦑 🦀 🐠 🐟 🐬 🐳 🐋 🦈 🐘 🦒 🦓 🐪 🐑 🐐 🌸 🌹 🌻 🌼 🌷 🌲 🌴 🌵 🍀 🍁 🍂 🌾',
  '🍕': '🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🍆 🥕 🌽 🍞 🧀 🍗 🍔 🍟 🍕 🌭 🌮 🍝 🍜 🍣 🍤 🍦 🍩 🍪 🎂 🍰 🍫 🍬 🍭 ☕ 🍵 🥤 🍺 🍷 🥂 🍾 🍽️',
  '⚽': '⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥊 🎯 🎮 🎲 🎧 🎤 🎸 🎹 🥁 🎨 🎬 🎪 🎭 🏏 🏑 ⛳ 🎳 🛹 🚴 🏊',
  '🚗': '🚗 🚕 🚌 🚓 🚑 🚒 🚚 🚜 🏍️ 🚲 ✈️ 🚀 🛸 🚁 ⛵ 🚢 🏠 🏢 🏥 🏫 🏖️ 🏝️ 🌍 🌙 ☀️ ⛅ 🌧️ ⛈️ ❄️ 🌈 🌊 🏔️ 🌋',
  '💡': '📱 💻 ⌨️ 🖥️ 📷 📹 📞 ☎️ 📺 📻 ⏰ 💡 🔋 🔌 💰 💳 💎 🔑 🔒 📌 📎 ✏️ 📝 📚 📦 ✉️ 📅 📊 🛒 🎒 👓 👟 👑 💍',
};
const emojiRecentKey = () => 'velo:emojiRecent';
let emojiTab = '🕘';
function emojiList(tab) {
  if (tab === '🕘') { try { return JSON.parse(localStorage.getItem(emojiRecentKey()) || '[]'); } catch (e) { return []; } }
  return (EMOJI[tab] || '').split(' ').filter(Boolean);
}
function renderEmojiPanel() {
  const tabs = ['🕘', ...Object.keys(EMOJI)];
  byId('epTabs').innerHTML = '<div class="ep-scroll">' + tabs.map(t => '<button type="button" class="ep-tab' + (t === emojiTab ? ' on' : '') + '" data-t="' + t + '">' + t + '</button>').join('') + '</div><button type="button" class="ep-del" id="epBack" aria-label="Delete">⌫</button>';
  const list = emojiList(emojiTab);
  byId('epGrid').innerHTML = list.length ? list.map(e => '<button type="button" data-e="' + e + '">' + e + '</button>').join('') : '<div class="ep-empty">Emojis you use show up here</div>';
  $$('#epTabs .ep-tab').forEach(b => b.addEventListener('click', () => { emojiTab = b.dataset.t; renderEmojiPanel(); }));
  $$('#epGrid [data-e]').forEach(b => b.addEventListener('click', () => insertEmoji(b.dataset.e)));
  byId('epBack').addEventListener('click', backspaceEmoji);
}
function insertEmoji(e) {
  const el = byId('msgInput');
  const s = el.selectionStart == null ? el.value.length : el.selectionStart, t = el.selectionEnd == null ? el.value.length : el.selectionEnd;
  el.value = el.value.slice(0, s) + e + el.value.slice(t);
  const pos = s + e.length; try { el.setSelectionRange(pos, pos); } catch (x) {}
  try { const r = JSON.parse(localStorage.getItem(emojiRecentKey()) || '[]').filter(x => x !== e); r.unshift(e); localStorage.setItem(emojiRecentKey(), JSON.stringify(r.slice(0, 24))); } catch (x) {}
  updateSendButton(); autosizeComposer(); scheduleDraftSave();
  if (state.currentChatId) { setTypingState(state.currentChatId, true); }
}
function backspaceEmoji() {
  const el = byId('msgInput');
  const s = el.selectionStart == null ? el.value.length : el.selectionStart, t = el.selectionEnd == null ? el.value.length : el.selectionEnd;
  if (s !== t) { el.value = el.value.slice(0, s) + el.value.slice(t); try { el.setSelectionRange(s, s); } catch (x) {} }
  else if (s > 0) { const before = Array.from(el.value.slice(0, s)); before.pop(); const nb = before.join(''); el.value = nb + el.value.slice(s); try { el.setSelectionRange(nb.length, nb.length); } catch (x) {} }
  updateSendButton(); autosizeComposer(); scheduleDraftSave();
}
function openEmoji() { if (emojiTab === '🕘' && !emojiList('🕘').length) emojiTab = '😀'; renderEmojiPanel(); byId('emojiPanel').classList.remove('hidden'); byId('emojiBtn').classList.add('on'); byId('msgInput').blur(); }
function closeEmoji() { byId('emojiPanel').classList.add('hidden'); byId('emojiBtn').classList.remove('on'); }
byId('emojiBtn').addEventListener('click', () => { if (byId('emojiPanel').classList.contains('hidden')) openEmoji(); else { closeEmoji(); byId('msgInput').focus(); } });
byId('msgInput').addEventListener('focus', closeEmoji);

// ---------- tap a quoted reply → jump to the original (1 s highlight) ----------
function jumpToMessage(id) {
  const el = byId('threadBody').querySelector('[data-msg="' + id + '"]');
  if (!el) { toast("That message isn't loaded in this chat."); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('reply-hit'); void el.offsetWidth; el.classList.add('reply-hit');
  setTimeout(() => el.classList.remove('reply-hit'), 1000);
}
function jumpToReplied(q) {
  const row = q.closest('.bubble-row'), chat = chats[state.currentChatId];
  if (!row || !chat) return;
  let id = q.dataset.rid;
  if (!id || !chat.messages.some(m => m.id === id)) {
    const qt = (q.querySelector('.qt') || {}).textContent || '';
    const idx = chat.messages.findIndex(m => m.id === row.dataset.msg);
    id = '';
    for (let i = idx - 1; i >= 0; i--) if (previewText(chat.messages[i]) === qt) { id = chat.messages[i].id; break; }
  }
  if (id) jumpToMessage(id); else toast("The original message isn't available.");
}

// ---------- edit my name + phone ----------
buildCountrySelect(byId('epCc'));
bindPhoneField('epPhone', 'epCc');
function openEditProfile() {
  const parts = String(state.me.name || '').trim().split(/\s+/);
  byId('epFirst').value = parts.shift() || ''; byId('epLast').value = parts.join(' ');
  const m = String(state.me.phone || '').match(/^(\+\d{1,3})\s+(.*)$/);
  if (m && Array.from(byId('epCc').options).some(o => o.value === m[1])) byId('epCc').value = m[1];
  byId('epCc').dispatchEvent(new Event('change'));
  byId('epPhone').value = m ? cleanPhone(m[2], ccInfo(byId('epCc').value)) : '';
  byId('epErr').textContent = '';
  showModal('editProfileModal');
  setTimeout(() => byId('epFirst').focus(), 80);
}
byId('acctEditBtn').addEventListener('click', openEditProfile);
byId('epCancel').addEventListener('click', () => hideModal('editProfileModal'));
byId('epSave').addEventListener('click', async () => {
  const err = (m) => { const e = byId('epErr'); e.textContent = m; e.classList.remove('shake'); void e.offsetWidth; e.classList.add('shake'); };
  const first = byId('epFirst').value.trim(), last = byId('epLast').value.trim();
  const info = ccInfo(byId('epCc').value), digits = cleanPhone(byId('epPhone').value, info);
  if (!first) return err('Please enter your first name.');
  if (digits.length < info.min) return err('Enter your full phone number (' + phoneLenText(info) + ' digits, no leading 0).');
  const name = [first, last].filter(Boolean).join(' '), phone = info.c + ' ' + digits;
  setBtnLoading(byId('epSave'), true);
  try {
    if (canonPhone(phone) !== canonPhone(state.me.phone || '')) {
      const other = await findUserByPhone(phone);
      if (other && other.id !== state.me.uid) { err('That phone number is already registered with Velo.'); return; }
    }
    await updateDoc(doc(db, 'veloUsers', state.me.uid), { name, phone });
    state.me.name = name; state.me.phone = phone;
    renderAccountScreen(); renderChatList(byId('chatSearch').value);
    hideModal('editProfileModal');
    toast('Profile updated');
  } catch (e) { console.error(e); err('Could not save — check your connection.'); }
  finally { setBtnLoading(byId('epSave'), false); }
});

// ---------- support link (asks first) ----------
const SUPPORT_URL = 'https://ksvelosupport.vercel.app';
const REPORT_BUG_URL = 'https://ksvelo.vercel.app/report';
function openExternalLink(url, title = 'Open this link?', text = '') {
  confirmAction(title, text || ('Are you sure you want to open ' + url + ' ? It opens in a new tab.'), () => { window.open(url, '_blank', 'noopener,noreferrer'); }, 'Open', true);
}
function openSupportLink() { openExternalLink(SUPPORT_URL); }
function openReportBugLink() {
  openExternalLink(REPORT_BUG_URL, 'Report a bug?', 'To report a bug, Velo needs to open ' + REPORT_BUG_URL + ' in a new tab. Do you want to open it now?');
}
byId('footHelp').addEventListener('click', openSupportLink);
byId('footAbout').addEventListener('click', () => showScreen('screen-about'));
byId('openAboutSettings').addEventListener('click', () => showScreen('screen-about'));
byId('aboutBack').addEventListener('click', () => goBack('screen-account'));
byId('aboutSupport').addEventListener('click', openSupportLink);

// ---------- keep Chrome's autofill / saved-password bar off every field ----------
function hardenInput(el) {
  if (!el || !el.matches || !el.matches('input, textarea')) return;
  if (['file', 'checkbox', 'radio', 'range', 'hidden'].includes(el.type)) return;
  el.setAttribute('autocomplete', 'off');
  el.setAttribute('data-lpignore', 'true'); el.setAttribute('data-1p-ignore', 'true'); el.setAttribute('data-form-type', 'other');
  if (!el.dataset.hardened) { el.dataset.hardened = '1'; el.setAttribute('name', 'x' + Math.random().toString(36).slice(2, 9)); }
}
$$('input, textarea').forEach(hardenInput);
document.addEventListener('error', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'IMG' || !t.closest) return;
  if (t.closest('.lp-img, .lc-img')) t.parentElement.remove();
  else if (t.closest('.lp-site, .lc-site')) t.remove();
}, true);
document.addEventListener('focusin', (e) => hardenInput(e.target));


// ---------------------------------------------------------------------
// account + settings
// ---------------------------------------------------------------------
function renderAccountScreen() {
  if (!state.me) return;
  setAvatar(byId('acctAvatar'), 'me', state.me.name, 'av-lg');
  byId('acctName').textContent = state.me.name;
  byId('acctEmail').textContent = state.me.email;
  byId('acctPhone').textContent = state.me.phone;
  paintMyBio();
  byId('acctPhotoRemove').classList.toggle('hidden', !state.me.photo);
  byId('acctVeloId').textContent = state.me.veloId;
  setAvatar(byId('drawerAvatar'), 'me', state.me.name, 'av-sm');
  byId('drawerUserName').textContent = state.me.username ? '@' + state.me.username : state.me.name;
  byId('drawerUserSub').textContent = 'Velo ID: ' + state.me.veloId;
}
byId('accountBack').addEventListener('click', () => goBack('screen-main'));
byId('openBackups').addEventListener('click', () => showScreen('screen-privacy'));
byId('openPrivacy').addEventListener('click', () => showScreen('screen-privacy'));
byId('openSettingsDetail').addEventListener('click', () => showScreen('screen-settings'));
byId('settingsBack').addEventListener('click', () => goBack('screen-account'));
byId('openAppearanceSettings').addEventListener('click', () => showScreen('screen-appearance'));
byId('appearanceBack').addEventListener('click', () => goBack('screen-settings'));
byId('openPrivacySettings').addEventListener('click', () => showScreen('screen-privacy'));
byId('privacyBack').addEventListener('click', () => goBack('screen-settings'));
byId('openNotifSettings').addEventListener('click', () => showScreen('screen-notifications'));
byId('notifBack').addEventListener('click', () => goBack('screen-settings'));
byId('openUpcomingSettings').addEventListener('click', () => showScreen('screen-upcoming'));
byId('upcomingBack').addEventListener('click', () => goBack('screen-settings'));
byId('openHelpSettings').addEventListener('click', () => showScreen('screen-help'));
byId('helpBack').addEventListener('click', () => goBack('screen-settings'));

function effectiveTheme(mode) {
  return mode === 'system' ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : mode;
}
function setTheme(mode) {
  document.body.setAttribute('data-theme', mode);
  document.body.setAttribute('data-eff', effectiveTheme(mode));
  const meta = byId('metaTheme'); if (meta) meta.setAttribute('content', effectiveTheme(mode) === 'light' ? '#f3f5fb' : '#050914');
  localStorage.setItem('velo:theme', mode);
  $$('#modeSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  byId('toggleThemeQuick').innerHTML = effectiveTheme(mode) === 'light'
    ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'
    : '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
}
$$('#modeSeg button').forEach(b => b.addEventListener('click', () => setTheme(b.dataset.mode)));
byId('toggleThemeQuick').addEventListener('click', () => {
  setTheme(document.body.getAttribute('data-eff') === 'light' ? 'dark' : 'light');
});
$$('#backupSeg button').forEach(b => b.addEventListener('click', () => {
  $$('#backupSeg button').forEach(x => x.classList.remove('active'));
  b.classList.add('active');
  localStorage.setItem('velo:backup', b.dataset.backup);
  refreshBackupStatus();
}));

['toggleLastSeen', 'toggleProfileDetails', 'toggleMuteCalls', 'toggleMuteMessages', 'toggleSounds'].forEach(id => {
  const el = byId(id);
  const saved = localStorage.getItem('velo:' + id);
  if (saved !== null) el.checked = saved === '1';
  el.addEventListener('change', () => localStorage.setItem('velo:' + id, el.checked ? '1' : '0'));
});

// ---------------------------------------------------------------------
// App password — a device-local lock layered on top of the real
// Google sign-in. Never sent anywhere; stored (as a salted hash) only
// in this browser's localStorage, per Velo account.
// ---------------------------------------------------------------------
// crypto.subtle only exists on https:// pages, so a plain-JS SHA-256 (same output) keeps the lock working everywhere
function sha256Hex(text) {
  const bytes = Array.from(new TextEncoder().encode(text));
  const K = [], H = [];
  for (let n = 2, c = 0; c < 64; n++) {
    let prime = true; for (let i = 2; i * i <= n; i++) if (n % i === 0) { prime = false; break; }
    if (!prime) continue;
    if (c < 8) H[c] = (Math.pow(n, 1 / 2) % 1 * 4294967296) | 0;
    K[c++] = (Math.pow(n, 1 / 3) % 1 * 4294967296) | 0;
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 255);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < bytes.length; off += 64) {
    const w = new Array(64);
    for (let i = 0; i < 16; i++) w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return H.map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
}
async function hashPassword(pw) {
  const input = 'velo-lock:' + pw;
  if (window.crypto && window.crypto.subtle) {
    const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex(input);
}
function pwKey() { return 'velo:pwhash:' + (state.me?.uid || ''); }
function askKey() { return 'velo:askAlways:' + (state.me?.uid || ''); }
function hasPassword() { return !!localStorage.getItem(pwKey()); }
function refreshPasswordUI() {
  const set = hasPassword();
  byId('passwordRowTitle').textContent = set ? 'Change Password' : 'Set A Password';
  byId('passwordRowSub').textContent = set ? 'Update or remove your device lock' : 'Adds an extra lock just for this device';
  byId('askPasswordRow').classList.toggle('hidden', !set);
  byId('removePasswordBtn').classList.toggle('hidden', !set);
  byId('forgotPasswordRow').classList.toggle('hidden', !set);
  refreshVerifyPhoneUI();
  byId('toggleAskPassword').checked = set && localStorage.getItem(askKey()) === '1';
}
let gateOnSuccess = null;
function requirePasswordGate(subtitle, onSuccess, { allowLogoutEscape = false } = {}) {
  if (!hasPassword()) { onSuccess(); return; }
  byId('passwordGateSub').textContent = subtitle;
  byId('passwordGateInput').value = '';
  byId('passwordGateLogout').classList.toggle('hidden', !allowLogoutEscape);
  gateOnSuccess = onSuccess;
  showModal('passwordGateModal');
  setTimeout(() => byId('passwordGateInput').focus(), 50);
}
function maybeShowOpenGate() {
  if (hasPassword() && localStorage.getItem(askKey()) === '1') {
    requirePasswordGate('Enter your password to open Velo.', () => {}, { allowLogoutEscape: true });
  }
}
byId('passwordGateSubmit').addEventListener('click', async () => {
  const entered = await hashPassword(byId('passwordGateInput').value);
  if (entered !== localStorage.getItem(pwKey())) { toast('Incorrect password'); return; }
  hideModal('passwordGateModal');
  const cb = gateOnSuccess; gateOnSuccess = null;
  if (cb) cb();
});
byId('passwordGateInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('passwordGateSubmit').click(); });
byId('passwordGateLogout').addEventListener('click', async () => {
  hideModal('passwordGateModal'); gateOnSuccess = null;
  await logoutAccount();
  showScreen('screen-welcome');
});
byId('passwordSettingBtn').addEventListener('click', () => {
  requirePasswordGate('Enter your current password to change it.', () => {
    byId('passwordSetTitle').textContent = hasPassword() ? 'Change Password' : 'Set A Password';
    byId('passwordSetInput').value = '';
    byId('passwordSetConfirm').value = '';
    showModal('passwordSetModal');
  });
});
byId('closePasswordSetModal').addEventListener('click', () => hideModal('passwordSetModal'));
byId('savePasswordBtn').addEventListener('click', async () => {
  const pw = byId('passwordSetInput').value;
  const confirm = byId('passwordSetConfirm').value;
  if (pw.length < 4) { toast('Use at least 4 characters'); return; }
  if (pw !== confirm) { toast("Passwords don't match"); return; }
  localStorage.setItem(pwKey(), await hashPassword(pw));
  hideModal('passwordSetModal');
  refreshPasswordUI();
  toast('Password saved');
});
byId('removePasswordBtn').addEventListener('click', () => {
  requirePasswordGate('Enter your password to remove it.', () => {
    localStorage.removeItem(pwKey());
    localStorage.removeItem(askKey());
    refreshPasswordUI();
    toast('Password removed');
  });
});
byId('toggleAskPassword').addEventListener('change', (e) => {
  const wantOn = e.target.checked;
  e.target.checked = !wantOn; // revert until the gate confirms; refreshPasswordUI() below sets the real state
  requirePasswordGate(wantOn ? 'Enter your password to turn this on.' : 'Enter your password to turn this off.', () => {
    localStorage.setItem(askKey(), wantOn ? '1' : '0');
    refreshPasswordUI();
  });
});
byId('reportBugsBtn').addEventListener('click', openReportBugLink);
byId('helpBtn').addEventListener('click', openSupportLink);
byId('logoutBtn').addEventListener('click', () => {
  confirmAction('Log out of Velo?', 'You can log back in anytime with your Velo ID, phone number, or Google account.', async () => {
    await logoutAccount();
    showScreen('screen-welcome');
    toast('Logged out');
  }, 'Log Out');
});
byId('deleteAccountBtn').addEventListener('click', () => {
  requirePasswordGate('Enter your password to delete your account.', () => {
    confirmAction('Delete your Velo account?', 'This permanently deletes your Velo profile (name, Velo ID, phone, username) and signs you out for good. This can\'t be undone.', async () => {
      try {
        // Google logins can go "stale" for sensitive actions, so re-prove
        // it's really them right before actually deleting anything.
        await veloReauth(auth.currentUser, googleProvider);
        const uid = auth.currentUser.uid;
        await deleteDoc(doc(db, 'veloUsers', uid));
        await deleteUser(auth.currentUser);
        localStorage.removeItem(pwKey());
        localStorage.removeItem(askKey());
        state.me = null;
        state.pendingGoogleUser = null;
        detachAllListeners();
        showScreen('screen-welcome');
        toast('Your Velo account has been deleted.');
      } catch (err) {
        if (err?.code === 'auth/popup-closed-by-user' || err?.code === 'auth/cancelled-popup-request') return;
        toast(friendlyAuthError(err));
      }
    }, 'Delete Forever');
  });
});

// ---------------------------------------------------------------------
// WhatsApp chat .zip import — imports locally into the open chat
// ---------------------------------------------------------------------
// =====================================================================
// SPLASH SCREEN — "Loading...." while the saved session is checked; if the
// device was logged in before it becomes "Loading Your Chats" + "n out of N".
// =====================================================================
const splashEl = byId('splash');
const splashStartedAt = Date.now();
const splashGuard = setTimeout(() => hideSplash(), window.VELO_WARM ? 2500 : 14000);   // never leave someone staring at the splash if the network is slow
function splashLoggedIn() {
  if (!splashEl.isConnected) return;
  byId('splashStatus').textContent = 'Loading Your Chats';
  byId('splashStatus').classList.add('steady');
  byId('splashProgress').classList.remove('hidden');
  splashProgress(0, 0);
}
function splashProgress(done, total) {
  if (!splashEl.isConnected) return;
  byId('splashCount').textContent = done + ' out of ' + total;
  byId('splashBar').style.width = (total ? Math.round(done / total * 100) : 100) + '%';
}
function hideSplash() {
  if (!splashEl.isConnected) return;
  clearTimeout(splashGuard);
  const wait = window.VELO_WARM ? 0 : Math.max(0, 1200 - (Date.now() - splashStartedAt));
  setTimeout(() => {
    splashEl.classList.add('out');
    setTimeout(() => splashEl.remove(), 650);
  }, wait);
}

// =====================================================================
// ADD CONTACT — name, then find them by Velo ID / phone / @username with
// a live "Velo User ✓ / Not A Velo User ✗" check.
// =====================================================================
const ac = { mode: 'velo', found: null, seq: 0, timer: null };
const TICK_SVG = '<svg class="v-ico ok" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" class="ring"/><path d="m7.5 12.5 3 3 6-7" class="mark"/></svg>';
const CROSS_SVG = '<svg class="v-ico bad" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" class="ring"/><path d="m8.5 8.5 7 7M15.5 8.5l-7 7" class="mark"/></svg>';
function acQuery() {
  if (ac.mode === 'velo') {
    const v = byId('acVeloId').value;
    return v.length === 5 ? { mode: 'velo', value: v } : null;
  }
  if (ac.mode === 'phone') {
    const info = ccInfo(byId('acCc').value);
    const d = cleanPhone(byId('acPhone').value, info);
    return d.length >= info.min ? { mode: 'phone', value: info.c + ' ' + d } : null;
  }
  const u = byId('acUser').value.trim();
  return u.length >= 3 ? { mode: 'user', value: u.toLowerCase(), raw: u } : null;
}
function renderAcVerify(kind) {
  const el = byId('acVerify');
  const hints = {
    velo: 'Enter their 5-digit Velo ID.',
    phone: 'Enter their number without the leading 0 (' + phoneLenText(ccInfo(byId('acCc').value)) + ' digits).',
    user: 'Enter their user name.',
  };
  if (kind === 'idle') el.innerHTML = '<span class="v-hint">' + hints[ac.mode] + '</span>';
  else if (kind === 'checking') el.innerHTML = '<span class="v-spin"></span><span class="v-hint">Checking…</span>';
  else if (kind === 'ok') el.innerHTML = '<span class="v-ok">' + TICK_SVG + 'Velo User</span>';
  else if (kind === 'none') el.innerHTML = '<span class="v-bad">' + CROSS_SVG + 'Not A Velo User</span>';
  else if (kind === 'self') el.innerHTML = '<span class="v-bad">' + CROSS_SVG + "That's your own account</span>";
  else if (kind === 'rules') el.innerHTML = '<span class="v-bad">' + CROSS_SVG + "Couldn't check — the server refused it (permission-denied)</span>";
  else if (kind === 'fail') el.innerHTML = '<span class="v-bad">' + CROSS_SVG + "Couldn't check — something went wrong, try again</span>";
  else el.innerHTML = '<span class="v-bad">' + CROSS_SVG + "Couldn't check — connection problem</span>";
}
function updateAcButton() {
  const btn = byId('acAddBtn');
  btn.disabled = !ac.found;
  const exists = ac.found && chats[chatIdFor(state.me.uid, ac.found.id)];
  byId('acAddLabel').textContent = exists ? 'Open Chat' : 'Add Friend';
}
async function runAcLookup(q) {
  const seq = ++ac.seq;
  let user = null;
  try {
    if (q.mode === 'velo') user = await findUserByVeloId(q.value);
    else if (q.mode === 'phone') user = await findUserByPhone(q.value);
    else { user = await findUserByUsername(q.value); if (!user && q.raw !== q.value) user = await findUserByUsername(q.raw); }
  } catch (err) { console.error(err); if (seq === ac.seq) renderAcVerify(fsErrKind(err) === 'network' ? 'error' : fsErrKind(err) === 'rules' ? 'rules' : 'fail'); return; }
  if (seq !== ac.seq) return;
  if (!user) { ac.found = null; renderAcVerify('none'); }
  else if (user.id === state.me.uid) { ac.found = null; renderAcVerify('self'); }
  else { ac.found = user; contacts[user.id] = user; renderAcVerify('ok'); }
  updateAcButton();
}
function scheduleAcLookup() {
  clearTimeout(ac.timer);
  ac.seq++; ac.found = null;
  const q = acQuery();
  updateAcButton();
  if (!q) { renderAcVerify('idle'); return; }
  renderAcVerify('checking');
  ac.timer = setTimeout(() => runAcLookup(q), 350);
}
function setAcMode(mode, focus = true) {
  ac.mode = mode;
  $$('#acSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  byId('acVeloWrap').classList.toggle('hidden', mode !== 'velo');
  byId('acPhoneWrap').classList.toggle('hidden', mode !== 'phone');
  byId('acUserWrap').classList.toggle('hidden', mode !== 'user');
  scheduleAcLookup();
  if (!focus) return;
  const focusId = mode === 'velo' ? 'acVeloId' : mode === 'phone' ? 'acPhone' : 'acUser';
  setTimeout(() => byId(focusId).focus(), 60);
}
function openAddContact() {
  ['acFirst', 'acLast', 'acVeloId', 'acPhone', 'acUser'].forEach(id => { byId(id).value = ''; });
  byId('acVeloCount').textContent = '0/5';
  try { const r = JSON.parse(localStorage.getItem('velo:region') || 'null'); if (r) byId('acCc').value = r.code; } catch (e) {}
  byId('acCc').dispatchEvent(new Event('change'));
  showScreen('screen-addcontact');
  setAcMode('velo', false);
  setTimeout(() => byId('acFirst').focus(), 120);
}
$$('#acSeg button').forEach(b => b.addEventListener('click', () => setAcMode(b.dataset.mode)));
byId('acVeloId').addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 5);
  byId('acVeloCount').textContent = e.target.value.length + '/5';
  scheduleAcLookup();
});
byId('acUser').addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/^@+/, '').replace(/[^a-zA-Z0-9._]/g, '').slice(0, 24);
  scheduleAcLookup();
});
bindPhoneField('acPhone', 'acCc', scheduleAcLookup);
byId('addContactBack').addEventListener('click', () => goBack('screen-main'));
byId('chatListBody').addEventListener('click', (e) => { if (e.target.closest('#emptyAddBtn')) openAddContact(); });
byId('acAddBtn').addEventListener('click', async () => {
  const user = ac.found;
  if (!user) return;
  const first = byId('acFirst').value.trim(), last = byId('acLast').value.trim();
  if (!first) {
    const f = byId('acFirst').parentElement;
    f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
    byId('acFirst').focus(); toast("Enter your friend's first name");
    return;
  }
  const full = [first, last].filter(Boolean).join(' ');
  setBtnLoading(byId('acAddBtn'), true);
  try {
    contacts[user.id] = user;
    setContactNickname(user.id, full);
    const chat = await getOrCreateChat1to1(user.id);
    renderChatList(byId('chatSearch').value);
    toast(first + ' is ready to chat');
    openChat(chat.id);
  } catch (err) {
    console.error(err);
    const k = fsErrKind(err);
    toast(k === 'network' ? 'Could not add that friend — check your connection.' : k === 'rules' ? 'Could not add that friend — the server refused it (permission-denied).' : 'Could not add that friend — ' + String((err && err.message) || 'unknown error').slice(0, 80));
  } finally { setBtnLoading(byId('acAddBtn'), false); }
});

// =====================================================================
// WhatsApp .zip import — asks "Who is <name>?" (Me / Friend) unless the
// friend is already saved under the same name, then writes the messages
// into the shared Firestore chat so BOTH people see them.
// =====================================================================
const imp = { file: null, chatId: null, parsed: null, names: [], roles: [] };
function openImportModal(targetChatId) {
  imp.chatId = targetChatId || null;
  imp.file = null;
  byId('importFileInput').value = '';
  byId('importDropLabel').textContent = 'Tap to choose a WhatsApp export .zip';
  byId('importDrop').classList.remove('has-file');
  showModal('importModal');
}
byId('closeImportModal').addEventListener('click', () => hideModal('importModal'));
byId('importFileInput').addEventListener('change', (e) => {
  imp.file = e.target.files[0] || null;
  if (imp.file) { byId('importDropLabel').textContent = imp.file.name; byId('importDrop').classList.add('has-file'); }
});
const WA_DT = String.raw`\[?(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp]\.?\s?[Mm]\.?)?)\]?`;
const WA_FULL = new RegExp('^' + WA_DT + '\\s*[-\\u2013]?\\s*([^:]{1,60}?):\\s([\\s\\S]*)$');
const WA_DATE_ONLY = new RegExp('^' + WA_DT);
function parseWAStamp(dateStr, timeStr, order) {
  const p = dateStr.split(/[./-]/).map(n => parseInt(n, 10));
  let day, month, year;
  if (String(dateStr).split(/[./-]/)[0].length === 4) { [year, month, day] = p; }
  else if (order === 'mdy') { [month, day, year] = p; }
  else { [day, month, year] = p; }
  if (year < 100) year += 2000;
  const tm = String(timeStr || '').replace(/\./g, '').trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?/);
  if (!tm) return NaN;
  let hour = parseInt(tm[1], 10);
  const min = parseInt(tm[2], 10), sec = parseInt(tm[3] || '0', 10);
  const ap = tm[4] ? tm[4].toLowerCase() : null;
  if (ap === 'pm' && hour < 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  const d = new Date(year, month - 1, day, hour, min, sec);
  return isNaN(d.getTime()) ? NaN : d.getTime();
}
// DD/MM vs MM/DD can't be read from one line, but across the whole file a value >12 settles it.
function detectDateOrder(lines) {
  let dmy = false, mdy = false;
  for (const l of lines) {
    const parts = l.date.split(/[./-]/);
    if (parts[0].length === 4) continue;
    const a = parseInt(parts[0], 10), b = parseInt(parts[1], 10);
    if (a > 12) dmy = true;
    if (b > 12) mdy = true;
  }
  return (mdy && !dmy) ? 'mdy' : 'dmy';
}
function parseWhatsAppExport(raw) {
  const text = raw.replace(/[\u200e\u200f\u202a-\u202e]/g, '').replace(/[\u202f\u00a0]/g, ' ');
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(WA_FULL);
    if (m) { cur = { date: m[1], time: m[2], sender: m[3].trim(), text: m[4].trim() }; out.push(cur); }
    else if (WA_DATE_ONLY.test(line)) { cur = null; }            // system line ("Messages are encrypted…", "X added Y")
    else if (cur && line.trim()) cur.text += '\n' + line.trim();
  }
  const order = detectDateOrder(out);
  return out.map(m => Object.assign(m, { ms: parseWAStamp(m.date, m.time, order) })).filter(m => !isNaN(m.ms));
}
function waText(t) {
  if (/^<?media omitted>?$/i.test(t) || /^<attached:.*>$/i.test(t) || /\(file attached\)\s*$/i.test(t)) return '📎 Media (not included in the import)';
  return t;
}
const normName = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sameName = (a, b) => { const x = normName(a), y = normName(b); return !!x && !!y && x === y; };
function friendNamesOf(chat) {
  const o = otherParticipant(chat);
  return [chatDisplayName(chat), o && o.name, o && contactNicknames[o.id], o && o.username].filter(Boolean);
}
function oneToOneChats() { return Object.values(chats).filter(c => !c.isGroup && otherParticipant(c)); }
byId('importConfirmBtn').addEventListener('click', async () => {
  if (!imp.file) { toast('Choose a .zip file first'); return; }
  if (typeof JSZip === 'undefined') { toast('Import library failed to load — check your connection'); return; }
  setBtnLoading(byId('importConfirmBtn'), true);
  try {
    const zip = await JSZip.loadAsync(imp.file);
    const entry = Object.values(zip.files).find(f => !f.dir && /\.txt$/i.test(f.name) && !/__MACOSX/.test(f.name));
    if (!entry) { toast('No chat .txt file found in that zip'); return; }
    const parsed = parseWhatsAppExport(await entry.async('string'));
    if (!parsed.length) { toast('Could not read any messages from that file'); return; }
    const counts = {};
    parsed.forEach(m => { counts[m.sender] = (counts[m.sender] || 0) + 1; });
    imp.names = Object.keys(counts).sort((x, y) => counts[y] - counts[x]).slice(0, 2);
    imp.parsed = parsed.filter(m => imp.names.includes(m.sender));
    imp.skipped = parsed.length - imp.parsed.length;
    hideModal('importModal');
    decideImportRoles();
  } catch (err) {
    console.error(err);
    toast('Could not read that zip file');
  } finally { setBtnLoading(byId('importConfirmBtn'), false); }
});
// Who is who? — asked EVERY time a WhatsApp .zip is imported.
//   Me     = the name in the zip that is you  → those messages go on the RIGHT, as sent by you
//   Friend = the other name in the zip        → those messages go on the LEFT, as sent by your friend
// A guess is pre-selected when we can tell (the last choice for that chat, or the name matching your account),
// but the sheet always opens and "Import" only works after the person confirms it.
const waKey = () => 'velo:waRoles:' + (state.me ? state.me.uid : '');
function waRemembered(chatId) { try { return (JSON.parse(localStorage.getItem(waKey()) || '{}'))[chatId] || null; } catch (e) { return null; } }
function waRemember(chatId, meName, friendName) {
  try { const all = JSON.parse(localStorage.getItem(waKey()) || '{}'); all[chatId] = { me: meName || '', friend: friendName || '' }; localStorage.setItem(waKey(), JSON.stringify(all)); } catch (e) { /* ignore */ }
}
function waGuess(names, chat) {
  const roles = names.map(() => null);
  let me = -1, fr = -1;
  const mem = chat && waRemembered(chat.id);
  if (mem) {
    me = names.findIndex(n => n === mem.me);
    if (me < 0 && names.length === 2) { const f = names.findIndex(n => n === mem.friend); if (f > -1) me = 1 - f; }
  }
  if (me < 0) me = names.findIndex(n => sameName(n, state.me.name) || sameName(n, contactNicknames[state.me.uid]));
  if (me < 0 && chat && names.length === 2) {
    const fn = friendNamesOf(chat);
    const hits = names.map((n, i) => fn.some(x => sameName(x, n)) ? i : -1).filter(i => i > -1);
    if (hits.length === 1) fr = hits[0];
  }
  if (me > -1) { roles[me] = 'me'; if (names.length === 2) roles[1 - me] = 'friend'; }
  else if (fr > -1) { roles[fr] = 'friend'; if (names.length === 2) roles[1 - fr] = 'me'; }
  return roles;
}
function decideImportRoles() {
  const pool = imp.chatId ? [chats[imp.chatId]].filter(Boolean) : oneToOneChats();
  if (!pool.length) { toast('Add your friend as a contact first, then import the chat.'); openAddContact(); return; }
  openWhoModal(pool);
}
function openWhoModal(pool) {
  const names = imp.names;
  const sel = byId('importTargetSelect');
  sel.innerHTML = pool.map(c => `<option value="${c.id}">${escapeHTML(chatDisplayName(c))}</option>`).join('');
  if (imp.chatId) sel.value = imp.chatId;
  byId('importTargetWrap').classList.toggle('hidden', !!imp.chatId);
  const targetChat = () => chats[imp.chatId || sel.value];
  imp.roles = waGuess(names, targetChat());
  imp.touched = false;
  const msgsOf = (n) => imp.parsed.filter(m => m.sender === n);
  const sample = imp.parsed.slice().sort((a, b) => a.ms - b.ms).slice(0, 4);
  byId('importWhoSub').textContent = imp.skipped > 0
    ? 'This export has more than two people — Velo imports the two who wrote the most and skips ' + imp.skipped + ' other messages.'
    : 'Pick which name in the WhatsApp file is you. Your messages go on the right, your friend’s on the left.';
  byId('importWhoRows').innerHTML = names.map((n, i) => `
    <div class="who-row" data-i="${i}" style="animation-delay:${i * 70}ms">
      <div class="who-head">
        <span class="who-av">${escapeHTML((Array.from(n.trim())[0] || '?').toUpperCase())}</span>
        <div class="who-meta"><div class="who-q">Who is <b>${escapeHTML(n)}</b>?</div><div class="who-n">${msgsOf(n).length.toLocaleString()} message${msgsOf(n).length === 1 ? '' : 's'} in the file</div></div>
      </div>
      <div class="seg who-seg"><button type="button" data-role="me">Me</button><button type="button" data-role="friend">Friend</button></div>
    </div>`).join('');
  byId('importWhoSwap').classList.toggle('hidden', names.length !== 2);
  const paint = (animate) => {
    $$('#importWhoRows .who-row').forEach(row => {
      const i = Number(row.dataset.i);
      row.dataset.role = imp.roles[i] || '';
      $$('button', row).forEach(b => b.classList.toggle('active', b.dataset.role === imp.roles[i]));
    });
    const mi = imp.roles.indexOf('me'), fi = imp.roles.indexOf('friend');
    byId('importWhoEq').innerHTML =
      `<div class="who-chip me${mi < 0 ? ' empty' : ''}"><span>Me</span><i>=</i><b>${mi < 0 ? 'pick a name above' : escapeHTML(names[mi])}</b><em>right side</em></div>` +
      `<div class="who-chip fr${fi < 0 ? ' empty' : ''}"><span>Friend</span><i>=</i><b>${fi < 0 ? 'pick a name above' : escapeHTML(names[fi])}</b><em>left side</em></div>`;
    byId('importWhoPrev').innerHTML = (mi < 0 && fi < 0)
      ? '<div class="wp-empty">Choose who is who to see how the chat will look.</div>'
      : sample.map((m, k) => {
        const role = imp.roles[names.indexOf(m.sender)];
        const out = role === 'me';
        return `<div class="wp-line ${out ? 'out' : 'in'}" style="animation-delay:${(animate ? k * 70 : 0)}ms"><span class="wp-name">${escapeHTML(out ? 'You' : m.sender)}</span><div class="bubble-row ${out ? 'out' : 'in'}"><div class="bubble">${escapeHTML(waText(m.text).slice(0, 120))}<div class="meta">${escapeHTML(m.time)}</div></div></div></div>`;
      }).join('');
    byId('importWhoGo').disabled = names.length === 2 ? (mi < 0 || fi < 0) : !imp.roles[0];
  };
  $$('#importWhoRows .who-row').forEach(row => {
    const i = Number(row.dataset.i);
    $$('button', row).forEach(b => b.addEventListener('click', () => {
      imp.touched = true;
      imp.roles[i] = b.dataset.role;
      if (names.length === 2) imp.roles[1 - i] = b.dataset.role === 'me' ? 'friend' : 'me';
      paint(true);
    }));
  });
  byId('importWhoSwap').onclick = () => { if (names.length !== 2) return; imp.touched = true; imp.roles = imp.roles[0] === 'me' ? ['friend', 'me'] : ['me', 'friend']; paint(true); };
  sel.onchange = () => { if (!imp.touched) { imp.roles = waGuess(names, targetChat()); paint(true); } };
  paint(true);
  showModal('importWhoModal');
}
byId('importWhoCancel').addEventListener('click', () => hideModal('importWhoModal'));
byId('importWhoGo').addEventListener('click', () => {
  if (!imp.parsed) return;
  const chatId = imp.chatId || byId('importTargetSelect').value;
  hideModal('importWhoModal');
  runImport(chatId);
});
function fnv(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); }
async function runImport(chatId) {
  const chat = chats[chatId], other = chat && otherParticipant(chat);
  if (!chat || !other) { toast('Pick a one-to-one chat to import into.'); return; }
  const meName = imp.names[imp.roles.indexOf('me')];
  waRemember(chatId, meName, imp.names[imp.roles.indexOf('friend')]);
  const msgs = imp.parsed.slice().sort((a, b) => a.ms - b.ms);
  const total = msgs.length;
  byId('importBar').style.width = '0%';
  byId('importCount').textContent = '0 / ' + total;
  showModal('importProgressModal');
  const seen = {}; let lastMs = -1, k = 0;
  const ids = [];
  let lastDoc = null;
  try {
    for (let i = 0; i < total; i += 400) {
      const batch = writeBatch(db);
      for (const m of msgs.slice(i, i + 400)) {
        k = (m.ms === lastMs) ? Math.min(k + 1, 999) : 0; lastMs = m.ms;
        const text = waText(m.text);
        const key = m.ms + '|' + m.sender + '|' + text;
        seen[key] = (seen[key] || 0) + 1;
        const id = 'wa_' + fnv(key + '|' + seen[key]) + fnv(seen[key] + '|' + text.length + '|' + m.sender);
        const from = (imp.roles.length && m.sender === meName) ? state.me.uid : other.id;
        batch.set(doc(db, 'chats', chatId, 'messages', id), {
          from, text, ts: Timestamp.fromMillis(m.ms + k), status: 'read',
          imported: true, importedBy: state.me.uid, importedName: m.sender,
        });
        ids.push(id);
        lastDoc = { from, text, ms: m.ms + k };
      }
      await batch.commit();
      const done = Math.min(i + 400, total);
      byId('importBar').style.width = Math.round(done / total * 100) + '%';
      byId('importCount').textContent = done + ' / ' + total;
    }
    const curTs = chat.lastMessage ? tsMillis(chat.lastMessage.ts) : 0;
    if (lastDoc && lastDoc.ms > curTs) {
      await updateDoc(doc(db, 'chats', chatId), { lastMessage: { text: lastDoc.text, ts: Timestamp.fromMillis(lastDoc.ms), from: lastDoc.from, imported: true } });
    }
    hideModal('importProgressModal');
    state.impAnim = { ids: new Set(ids.slice(-40)), until: Date.now() + 8000 };
    toast('Imported ' + total.toLocaleString() + ' messages — you and ' + (contactNicknames[other.id] || other.name).split(' ')[0] + ' can both see them');
    openChat(chatId);
  } catch (err) {
    console.error(err);
    hideModal('importProgressModal');
    toast(err && err.code === 'permission-denied' ? 'Firestore rules block imported messages — publish the updated firestore.rules.' : 'Import stopped — check your connection and try again.');
  }
}

// =====================================================================
// Search inside a chat
// =====================================================================
const csearch = { ids: [], idx: -1 };
function openInChatSearch() {
  byId('chatSearchBar').classList.remove('hidden');
  byId('inChatSearch').focus();
}
function closeInChatSearch() {
  byId('chatSearchBar').classList.add('hidden');
  byId('inChatSearch').value = '';
  byId('inChatSearchCount').textContent = '';
  csearch.ids = []; csearch.idx = -1;
  $$('#threadBody .flash').forEach(el => el.classList.remove('flash'));
}
function gotoSearchMatch() {
  const n = csearch.ids.length;
  byId('inChatSearchCount').textContent = n ? (csearch.idx + 1) + ' of ' + n : (byId('inChatSearch').value.trim() ? 'No results' : '');
  if (!n) return;
  $$('#threadBody .flash').forEach(el => el.classList.remove('flash'));
  const el = byId('threadBody').querySelector('[data-msg="' + csearch.ids[csearch.idx] + '"]');
  if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); }
}
function runInChatSearch() {
  const q = byId('inChatSearch').value.trim().toLowerCase();
  const chat = chats[state.currentChatId];
  if (!q || !chat) { csearch.ids = []; csearch.idx = -1; gotoSearchMatch(); return; }
  csearch.ids = chat.messages.filter(m => !m.system && previewText(m).toLowerCase().includes(q)).map(m => m.id);
  csearch.idx = csearch.ids.length - 1;
  gotoSearchMatch();
}
byId('openChatSearch').addEventListener('click', () => (byId('chatSearchBar').classList.contains('hidden') ? openInChatSearch() : closeInChatSearch()));
byId('inChatClose').addEventListener('click', closeInChatSearch);
byId('inChatSearch').addEventListener('input', runInChatSearch);
byId('inChatSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('inChatPrev').click(); });
byId('inChatPrev').addEventListener('click', () => { if (csearch.ids.length) { csearch.idx = (csearch.idx - 1 + csearch.ids.length) % csearch.ids.length; gotoSearchMatch(); } });
byId('inChatNext').addEventListener('click', () => { if (csearch.ids.length) { csearch.idx = (csearch.idx + 1) % csearch.ids.length; gotoSearchMatch(); } });

// =====================================================================
// Block / report / disappearing messages (profile screen)
// =====================================================================
function isBlocked(uid) { return !!(state.me && Array.isArray(state.me.blocked) && state.me.blocked.includes(uid)); }
function syncComposerBlocked(chat) {
  const peer = chat && !chat.isGroup ? otherParticipant(chat) : null;
  const blocked = !!(peer && isBlocked(peer.id));
  byId('msgInput').disabled = blocked;
  byId('msgInput').placeholder = blocked ? 'You blocked this contact' : 'Write a text....';
}
function syncProfileExtras(chat) {
  const peer = chat.isGroup ? null : otherParticipant(chat);
  byId('profileBlock').classList.toggle('hidden', !peer);
  byId('profileReport').classList.toggle('hidden', !peer);
  byId('profileStore').classList.toggle('hidden', !shopSeller(chat));
  if (peer) byId('profileBlockLabel').textContent = isBlocked(peer.id) ? 'Unblock' : 'Block';
  const ms = chat.disappearMs || 0;
  byId('disappearSelect').value = String(ms);
  byId('disappearSub').textContent = ms ? 'New messages vanish after ' + (ms === 86400000 ? '24 hours' : ms === 604800000 ? '7 days' : '90 days') : 'Off';
}
byId('disappearSelect').addEventListener('change', async (e) => {
  const chatId = state.currentProfileId, chat = chats[chatId];
  if (!chat) return;
  const ms = Number(e.target.value);
  try {
    await updateDoc(doc(db, 'chats', chatId), { disappearMs: ms });
    chat.disappearMs = ms;
    await addDoc(collection(db, 'chats', chatId, 'messages'), { system: true, text: ms ? state.me.name + ' turned on disappearing messages' : state.me.name + ' turned off disappearing messages', ts: serverTimestamp() });
    syncProfileExtras(chat);
    toast(ms ? 'Disappearing messages on' : 'Disappearing messages off');
  } catch (err) { console.error(err); toast('Could not change that setting.'); syncProfileExtras(chat); }
});
setInterval(() => {   // keep expired messages from lingering while a chat is open
  const chat = chats[state.currentChatId];
  if (!chat || !chat.disappearMs) return;
  const cutoff = Date.now() - chat.disappearMs;
  const before = chat.messages.length;
  chat.messages = chat.messages.filter(m => m.system || m.ts >= cutoff);
  if (chat.messages.length !== before) renderThread();
}, 60000);
byId('profileBlock').addEventListener('click', () => {
  const chat = chats[state.currentProfileId], peer = chat && otherParticipant(chat);
  if (!peer) return;
  const blocked = isBlocked(peer.id), name = chatDisplayName(chat);
  confirmAction(blocked ? 'Unblock ' + name + '?' : 'Block ' + name + '?',
    blocked ? 'You will be able to message each other again.' : "You won't see their messages or get notifications, and you can't message them until you unblock.",
    async () => {
      try {
        await updateDoc(doc(db, 'veloUsers', state.me.uid), { blocked: blocked ? arrayRemove(peer.id) : arrayUnion(peer.id) });
        const list = (state.me.blocked || []).filter(x => x !== peer.id);
        state.me.blocked = blocked ? list : [...list, peer.id];
        syncProfileExtras(chat); syncComposerBlocked(chat); renderThread();
        toast(blocked ? name + ' unblocked' : name + ' blocked');
      } catch (err) { console.error(err); toast('Could not update the block list.'); }
    }, blocked ? 'Unblock' : 'Block');
});
byId('profileReport').addEventListener('click', () => {
  const chat = chats[state.currentProfileId], peer = chat && otherParticipant(chat);
  if (!peer) return;
  reportUser({ id: peer.id, name: chatDisplayName(chat), veloId: peer.veloId });
});
byId('reportCancel').addEventListener('click', () => hideModal('reportModal'));
byId('reportSend').addEventListener('click', async () => {
  const chat = chats[state.currentProfileId], peer = chat && otherParticipant(chat);
  if (!peer) return;
  setBtnLoading(byId('reportSend'), true);
  try {
    await addDoc(collection(db, 'reports'), { uid: state.me.uid, status: 'open', type: 'velo-user', reportedUid: peer.id, reportedVeloId: peer.veloId || '', chatId: chat.id, reason: byId('reportReason').value, createdAt: serverTimestamp() });
    hideModal('reportModal');
    toast('Report sent — thank you');
  } catch (err) { console.error(err); toast('Could not send the report.'); }
  finally { setBtnLoading(byId('reportSend'), false); }
});

// =====================================================================
// Polls
// =====================================================================
function addPollOptionField(value = '') {
  if ($$('#pollOptions input').length >= 5) { toast('Up to 5 options'); return; }
  const wrap = document.createElement('div');
  wrap.className = 'field'; wrap.style.marginBottom = '8px';
  wrap.innerHTML = '<input placeholder="Option" maxlength="60">';
  wrap.querySelector('input').value = value;
  byId('pollOptions').appendChild(wrap);
}
byId('attachPoll').addEventListener('click', () => {
  closeOpenSheet();
  byId('pollQuestion').value = '';
  byId('pollOptions').innerHTML = '';
  addPollOptionField(); addPollOptionField();
  showModal('pollModal');
});
byId('pollAddOpt').addEventListener('click', () => addPollOptionField());
byId('pollCancel').addEventListener('click', () => hideModal('pollModal'));
byId('pollSend').addEventListener('click', async () => {
  const question = byId('pollQuestion').value.trim();
  const options = $$('#pollOptions input').map(i => i.value.trim()).filter(Boolean);
  if (!question || options.length < 2) { toast('Add a question and at least 2 options'); return; }
  setBtnLoading(byId('pollSend'), true);
  const ok = await sendRichMessage({ kind: 'poll', question, options, votes: {} }, '📊 ' + question);
  setBtnLoading(byId('pollSend'), false);
  if (ok) hideModal('pollModal');
});

// header refresh must also respect blocked contacts + clear any open search
const _refreshChatHeader = refreshChatHeader;
refreshChatHeader = function (chatId) { _refreshChatHeader(chatId); syncComposerBlocked(chats[chatId]); };

// ---------------------------------------------------------------------
// boot — verify whether this device was logged in before.
//   no saved session  -> splash says "Loading....", then Welcome
//   saved session     -> splash says "Loading Your Chats  n out of N", then Chats
// ---------------------------------------------------------------------
// =====================================================================
// Store: a business seller's catalog + floating cart inside the chat with them
//   catalog lives at veloUsers/{seller}/businessUsers/catalog/items/{id}
//   (+ a small meta doc veloUsers/{seller}/businessUsers/catalog with {name, cat, cur})
//   the cart is kept on this device only, per seller, until the order is sent as a chat message
// =====================================================================
const shop = { cache: {}, carts: {}, pending: {}, sellerId: '', seq: 0 };
function shopSeller(chat) {
  if (!chat || chat.isGroup || chat.isNote) return null;
  const p = otherParticipant(chat);
  return p && p.accountType === 'business' ? p : null;
}
function shopMoney(n, cur) { return String(cur || 'USD') + ' ' + (Number(n) || 0).toFixed(2); }
const shopKey = (sid) => 'velo:cart:' + (state.me ? state.me.uid : '') + ':' + sid;
function shopCart(sid) {
  if (shop.carts[sid]) return shop.carts[sid];
  const c = {};
  try {
    const j = JSON.parse(localStorage.getItem(shopKey(sid)) || '{}');
    if (j && typeof j === 'object') Object.keys(j).forEach(k => { const q = Math.floor(Number(j[k])); if (q > 0) c[k] = Math.min(q, 99); });
  } catch (e) {}
  return (shop.carts[sid] = c);
}
function shopSaveCart(sid) {
  try {
    const c = shop.carts[sid] || {};
    if (Object.keys(c).length) localStorage.setItem(shopKey(sid), JSON.stringify(c)); else localStorage.removeItem(shopKey(sid));
  } catch (e) {}
}
function shopSetQty(sid, id, q) {
  const c = shopCart(sid);
  q = Math.max(0, Math.min(99, Math.floor(q) || 0));
  if (q) c[id] = q; else delete c[id];
  shopSaveCart(sid);
}
function shopLines(sid) {
  const cat = shop.cache[sid];
  if (!cat || cat.err) return [];
  const c = shopCart(sid);
  return cat.items.filter(it => c[it.id] && it.s !== 'out').map(it => ({ it, q: c[it.id] }));
}
const shopCount = (sid) => shopLines(sid).reduce((a, l) => a + l.q, 0);
const shopTotal = (sid) => shopLines(sid).reduce((a, l) => a + l.q * l.it.p, 0);

async function shopLoad(sid, force) {
  const hit = shop.cache[sid];
  if (hit && !force && Date.now() - hit.at < 45000) return hit;
  if (shop.pending[sid]) return shop.pending[sid];
  const job = (async () => {
    let res;
    try {
      const snap = await getDocs(collection(db, 'veloUsers', sid, 'businessUsers', 'catalog', 'items'));
      const items = snap.docs.map(d => {
        const x = d.data() || {};
        return {
          id: d.id, t: String(x.t || '').slice(0, 60), p: Math.max(0, Number(x.p) || 0),
          s: ['in', 'low', 'out'].includes(x.s) ? x.s : 'in', d: String(x.d || '').slice(0, 200),
          img: typeof x.img === 'string' ? x.img : '',
        };
      }).filter(it => it.t);
      let meta = {};
      try { const m = await getDoc(doc(db, 'veloUsers', sid, 'businessUsers', 'catalog')); if (m.exists()) meta = m.data() || {}; } catch (e) {}
      res = { at: Date.now(), items, name: String(meta.name || '').slice(0, 60), cat: String(meta.cat || '').slice(0, 40), cur: String(meta.cur || 'USD').slice(0, 6), err: false };
      const c = shopCart(sid); let changed = false;
      Object.keys(c).forEach(k => { if (!items.some(i => i.id === k)) { delete c[k]; changed = true; } });
      if (changed) shopSaveCart(sid);
    } catch (e) {
      console.warn('Store: could not read the catalog (check Firestore rules for veloUsers/{uid}/businessUsers/catalog)', e);
      res = { at: Date.now(), items: [], name: '', cat: '', cur: 'USD', err: true };
    }
    shop.cache[sid] = res;
    return res;
  })();
  shop.pending[sid] = job;
  try { return await job; } finally { delete shop.pending[sid]; }
}
function paintCartFab(sid) {
  const fab = byId('cartFab'), n = byId('cartFabN'), scr = byId('screen-chat');
  const cat = sid ? shop.cache[sid] : null;
  const show = !!(cat && !cat.err && cat.items.length);
  fab.classList.toggle('hidden', !show);
  scr.classList.toggle('has-cart', show);
  const c = show ? shopCount(sid) : 0;
  n.textContent = c > 99 ? '99+' : String(c);
  n.classList.toggle('hidden', !c);
  fab.setAttribute('aria-label', c ? 'Store and cart, ' + c + (c === 1 ? ' item' : ' items') : 'Store and cart');
}
function shopSync() {
  const my = ++shop.seq;
  const seller = shopSeller(chats[state.currentChatId]);
  if (!seller || isBlocked(seller.id)) { paintCartFab(''); return; }
  const sid = seller.id;
  paintCartFab(sid);
  shopLoad(sid).then(() => { if (my === shop.seq) paintCartFab(sid); }).catch(() => {});
}
function paintShopFoot(sid) {
  const n = sid ? shopCount(sid) : 0, cat = shop.cache[sid];
  byId('shopSumTx').textContent = n ? n + (n === 1 ? ' item' : ' items') : 'Your cart is empty';
  byId('shopSumTotal').textContent = n && cat ? shopMoney(shopTotal(sid), cat.cur) : '';
  byId('shopSend').disabled = !n;
  byId('shopClear').classList.toggle('hidden', !n);
}
function renderShop() {
  const sid = shop.sellerId, cat = shop.cache[sid], seller = contacts[sid];
  const body = byId('shopBody'), top = body.scrollTop;
  byId('shopTitle').textContent = (cat && cat.name) || (seller && seller.name) || 'Store';
  if (!cat) {
    byId('shopSub').textContent = 'Loading items…';
    body.innerHTML = '<div class="shop-empty">Loading…</div>';
    paintShopFoot(sid);
    return;
  }
  const c = shopCart(sid);
  byId('shopSub').textContent = cat.err ? 'Could not load items' : cat.items.length + (cat.items.length === 1 ? ' item' : ' items') + (cat.cat ? ' · ' + cat.cat : '');
  if (cat.err) body.innerHTML = '<div class="shop-empty">Couldn’t load this store right now. Please try again in a moment.</div>';
  else if (!cat.items.length) body.innerHTML = '<div class="shop-empty">This business hasn’t added any items yet.</div>';
  else {
    body.innerHTML = cat.items.map(it => {
      const id = escapeHTML(it.id), q = c[it.id] || 0, out = it.s === 'out', src = safeMediaSrc(it.img, 'image');
      const img = src
        ? '<button type="button" class="shop-img" data-sa="view" data-id="' + id + '" aria-label="View photo"><img src="' + src + '" alt=""></button>'
        : '<div class="shop-img ph"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 7h12l1 13H5L6 7z"/><path d="M9 7a3 3 0 0 1 6 0"/></svg></div>';
      const act = out ? '<span class="shop-out">Unavailable</span>'
        : q ? '<div class="shop-step"><button type="button" data-sa="dec" data-id="' + id + '" aria-label="Remove one">−</button><b>' + q + '</b><button type="button" data-sa="inc" data-id="' + id + '" aria-label="Add one">+</button></div>'
        : '<button type="button" class="shop-add" data-sa="add" data-id="' + id + '">Add</button>';
      const st = it.s === 'out' ? 'Out of stock' : it.s === 'low' ? 'Low stock' : 'In stock';
      return '<div class="shop-item' + (out ? ' out' : '') + '">' + img +
        '<div class="shop-tx"><div class="shop-t">' + escapeHTML(it.t) + '</div>' + (it.d ? '<div class="shop-d">' + escapeHTML(it.d) + '</div>' : '') +
        '<div class="shop-meta"><span class="shop-pr">' + escapeHTML(shopMoney(it.p, cat.cur)) + '</span><span class="shop-st ' + it.s + '">' + st + '</span></div></div>' +
        '<div class="shop-act">' + act + '</div></div>';
    }).join('');
  }
  body.scrollTop = top;
  paintShopFoot(sid);
}
function openShopSheet() {
  const seller = shopSeller(chats[state.currentChatId]);
  if (!seller) { toast('This chat has no store.'); return; }
  const sid = seller.id;
  shop.sellerId = sid;
  renderShop();
  openSheetById('shopSheet');
  const stale = Date.now() - ((shop.cache[sid] && shop.cache[sid].at) || 0) > 8000;
  shopLoad(sid, stale).then(() => {
    if (shop.sellerId !== sid || !openSheetEl || openSheetEl.id !== 'shopSheet') return;
    renderShop(); paintCartFab(sid);
  }).catch(() => {});
}
byId('shopBody').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sa]');
  if (!b) return;
  const sid = shop.sellerId, cat = shop.cache[sid];
  if (!cat) return;
  const it = cat.items.find(x => x.id === b.dataset.id);
  if (!it) return;
  const a = b.dataset.sa, q = shopCart(sid)[it.id] || 0;
  if (a === 'view') { openImgViewer(it.img, it.t, { canSave: false }); return; }
  if (it.s === 'out') return;
  shopSetQty(sid, it.id, a === 'dec' ? q - 1 : q + 1);
  renderShop(); paintCartFab(sid);
});
byId('cartFab').addEventListener('click', openShopSheet);
byId('shopClose').addEventListener('click', closeOpenSheet);
byId('shopClear').addEventListener('click', () => {
  const sid = shop.sellerId;
  shop.carts[sid] = {}; shopSaveCart(sid);
  renderShop(); paintCartFab(sid);
});
byId('profileStore').addEventListener('click', () => {
  const id = state.currentProfileId;
  if (!id) return;
  openChat(id);
  openShopSheet();
});
byId('shopSend').addEventListener('click', async () => {
  const sid = shop.sellerId, cat = shop.cache[sid], chat = chats[state.currentChatId], seller = shopSeller(chat);
  if (!cat || !seller || seller.id !== sid) { toast('Open the seller’s chat to place an order.'); return; }
  const lines = shopLines(sid);
  if (!lines.length) return;
  const total = shopTotal(sid), count = shopCount(sid), note = byId('shopNote').value.trim().slice(0, 120);
  const orderId = 'ORD-' + Date.now().toString(36).slice(-4).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase();
  const items = lines.map(l => ({ id: l.it.id, t: l.it.t, p: l.it.p, q: l.q }));
  const text = 'Order ' + orderId + '\n' + items.map(i => i.q + ' × ' + i.t + ' — ' + shopMoney(i.p * i.q, cat.cur)).join('\n') + '\nTotal ' + shopMoney(total, cat.cur) + (note ? '\nNote: ' + note : '');
  const btn = byId('shopSend');
  setBtnLoading(btn, true);
  const ok = await sendRichMessage({ kind: 'order', orderId, items, total, cur: cat.cur, note, text }, '🛒 Order · ' + count + (count === 1 ? ' item' : ' items') + ' · ' + shopMoney(total, cat.cur));
  setBtnLoading(btn, false);
  if (!ok) return;
  shop.carts[sid] = {}; shopSaveCart(sid);
  byId('shopNote').value = '';
  closeOpenSheet();
  paintCartFab(sid);
  toast('Order sent');
});
function orderHTML(m, out) {
  const items = Array.isArray(m.items) ? m.items.slice(0, 60) : [], cur = String(m.cur || 'USD').slice(0, 6);
  const rows = items.map(i => {
    const q = Math.max(1, Math.floor(Number(i && i.q)) || 1), p = Number(i && i.p) || 0;
    return '<div class="ordc-row"><span class="ordc-q">' + q + '×</span><span class="ordc-t">' + escapeHTML(String((i && i.t) || '')) + '</span><span class="ordc-p">' + escapeHTML(shopMoney(p * q, cur)) + '</span></div>';
  }).join('');
  return '<div class="ordc"><div class="ordc-h"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2 3h3l2.6 12.4a1.6 1.6 0 0 0 1.6 1.3h8.2a1.6 1.6 0 0 0 1.6-1.2L21 8H6"/></svg><b>Order</b><span class="ordc-id">' + escapeHTML(String(m.orderId || '')) + '</span></div>' +
    rows + '<div class="ordc-tot"><span>Total</span><b>' + escapeHTML(shopMoney(m.total, cur)) + '</b></div>' +
    (m.note ? '<div class="ordc-note">' + escapeHTML(String(m.note)) + '</div>' : '') +
    (!out && typeof window.__bizOrderBtn === 'function' ? window.__bizOrderBtn(m) : '') + '</div>';
}

// =====================================================================
// Reactions: hold a message → emoji pop-up right on the message; reactions sit under the bubble
//   stored on the message doc as reactions: { [uid]: emoji }
// =====================================================================
const REACT_DEFAULT = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉'];
const reactFreqKey = () => 'velo:reactFreq:' + (state.me ? state.me.uid : '');
function reactFreq() { try { const o = JSON.parse(localStorage.getItem(reactFreqKey()) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } }
function bumpReactFreq(e) {
  try {
    const f = reactFreq();
    f[e] = (Number(f[e]) || 0) + 1;
    const keys = Object.keys(f);
    if (keys.length > 40) keys.sort((a, b) => f[a] - f[b]).slice(0, keys.length - 40).forEach(k => { if (k !== e) delete f[k]; });
    localStorage.setItem(reactFreqKey(), JSON.stringify(f));
  } catch (x) {}
}
function topReactEmojis() {
  const f = reactFreq();
  const out = Object.keys(f).filter(e => Number(f[e]) > 0).sort((a, b) => f[b] - f[a]).slice(0, 8);
  REACT_DEFAULT.forEach(e => { if (out.length < 8 && !out.includes(e)) out.push(e); });
  return out;
}
function reactionsHTML(m) {
  const r = m.reactions;
  if (!r || typeof r !== 'object') return '';
  const g = {}, order = [];
  Object.keys(r).forEach(u => {
    const e = r[u];
    if (typeof e !== 'string' || !e || e.length > 16) return;
    if (!g[e]) { g[e] = { n: 0, mine: false }; order.push(e); }
    g[e].n++;
    if (state.me && u === state.me.uid) g[e].mine = true;
  });
  if (!order.length) return '';
  order.sort((a, b) => g[b].n - g[a].n);
  return '<div class="rxs">' + order.map(e => '<button type="button" class="rx' + (g[e].mine ? ' mine' : '') + '" data-mid="' + escapeHTML(m.id) + '" data-e="' + escapeHTML(e) + '" aria-label="Reaction ' + escapeHTML(e) + (g[e].n > 1 ? ', ' + g[e].n + ' people' : '') + '">' + escapeHTML(e) + (g[e].n > 1 ? '<span>' + g[e].n + '</span>' : '') + '</button>').join('') + '</div>';
}
async function setReaction(chatId, msgId, emoji) {
  const m = findMsg(chatId, msgId);
  if (!m || !state.me) return;
  const chat = chats[chatId], peer = chat && !chat.isGroup ? otherParticipant(chat) : null;
  if (peer && isBlocked(peer.id)) { toast('Unblock this contact to react'); return; }
  const me = state.me.uid, before = m.reactions, cur = before && before[me], next = cur === emoji ? null : emoji;
  m.reactions = Object.assign({}, before || {});
  if (next) m.reactions[me] = next; else delete m.reactions[me];
  if (state.currentChatId === chatId) renderThread();
  if (next) bumpReactFreq(next);
  try { await updateDoc(doc(db, 'chats', chatId, 'messages', msgId), { ['reactions.' + me]: next || deleteField() }); }
  catch (err) {
    console.error(err);
    m.reactions = before;
    if (state.currentChatId === chatId) renderThread();
    toast('Could not react — check your connection.');
  }
}

const rxp = { open: false, chatId: '', msgId: '', ex: false, tab: '😀' };
const RXP_PLUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const RXP_DOTS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>';
const rxpRow = () => $$('#threadBody .bubble-row[data-msg]').find(r => r.dataset.msg === rxp.msgId) || null;
function openReactPop(chatId, msgId) {
  const msg = findMsg(chatId, msgId);
  if (!msg || msg.system) return;
  rxp.open = true; rxp.chatId = chatId; rxp.msgId = msgId; rxp.ex = false;
  byId('rxpPop').classList.add('hidden');     // restart the pop-in animation each time
  paintReactPop();
}
function paintReactPop() {
  const pop = byId('rxpPop'), msg = findMsg(rxp.chatId, rxp.msgId);
  if (!msg) { closeReactPop(); return; }
  const mine = (msg.reactions && state.me && msg.reactions[state.me.uid]) || '';
  if (!rxp.ex) {
    pop.className = 'rxp hidden';
    pop.innerHTML = '<div class="rxp-bar">' + topReactEmojis().map(e => '<button type="button" class="rxp-e' + (e === mine ? ' on' : '') + '" data-e="' + escapeHTML(e) + '" aria-label="React ' + escapeHTML(e) + '">' + escapeHTML(e) + '</button>').join('') +
      '<button type="button" class="rxp-plus" data-rx="plus" aria-label="More emojis">' + RXP_PLUS + '</button><button type="button" class="rxp-dots" data-rx="more" aria-label="Message options">' + RXP_DOTS + '</button></div>';
  } else {
    const tabs = Object.keys(EMOJI);
    if (!tabs.includes(rxp.tab)) rxp.tab = tabs[0];
    pop.className = 'rxp rxp-ex hidden';
    pop.innerHTML = '<div class="rxp-tabs">' + tabs.map(t => '<button type="button" class="rxp-tab' + (t === rxp.tab ? ' on' : '') + '" data-t="' + escapeHTML(t) + '">' + t + '</button>').join('') + '</div>' +
      '<div class="rxp-grid">' + (EMOJI[rxp.tab] || '').split(' ').filter(Boolean).map(e => '<button type="button" class="rxp-g' + (e === mine ? ' on' : '') + '" data-e="' + escapeHTML(e) + '">' + e + '</button>').join('') + '</div>';
  }
  byId('rxpBack').classList.remove('hidden');
  positionReactPop();
  const row = rxpRow();
  $$('#threadBody .bubble-row.rxp-hl').forEach(r => { if (r !== row) r.classList.remove('rxp-hl'); });
  if (row) row.classList.add('rxp-hl');
}
function positionReactPop() {
  const pop = byId('rxpPop'), scr = byId('screen-chat'), row = rxpRow();
  if (!row) { closeReactPop(); return; }
  pop.classList.remove('hidden');
  const sr = scr.getBoundingClientRect(), th = byId('threadBody').getBoundingClientRect();
  const br = (row.querySelector('.bubble') || row).getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight, gap = 8, out = row.classList.contains('out');
  let left = out ? br.right - sr.left - pw : br.left - sr.left;
  left = Math.max(8, Math.min(left, sr.width - pw - 8));
  const above = br.top - th.top >= ph + gap + 4;
  let top = above ? br.top - sr.top - ph - gap : br.bottom - sr.top + gap;
  top = Math.max(th.top - sr.top + 4, Math.min(top, sr.height - ph - 8));
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  pop.style.transformOrigin = (out ? 'right ' : 'left ') + (above ? 'bottom' : 'top');
}
function closeReactPop() {
  if (!rxp.open) return;
  rxp.open = false;
  byId('rxpPop').classList.add('hidden');
  byId('rxpBack').classList.add('hidden');
  $$('#threadBody .bubble-row.rxp-hl').forEach(r => r.classList.remove('rxp-hl'));
}
byId('rxpBack').addEventListener('click', closeReactPop);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeReactPop(); closeMsgInfo(); } });
byId('rxpPop').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const chatId = rxp.chatId, msgId = rxp.msgId;
  if (b.dataset.e) { closeReactPop(); setReaction(chatId, msgId, b.dataset.e); return; }
  if (b.dataset.rx === 'plus') { rxp.ex = true; byId('rxpPop').classList.remove('hidden'); paintReactPop(); return; }
  if (b.dataset.rx === 'more') { closeReactPop(); openMsgActionSheet(chatId, msgId); return; }
  if (b.dataset.t) { rxp.tab = b.dataset.t; paintReactPop(); const g = byId('rxpPop').querySelector('.rxp-grid'); if (g) g.scrollTop = 0; }
});
function reactPopAfterRender() {
  if (rxp.open) {
    const row = state.currentChatId === rxp.chatId && findMsg(rxp.chatId, rxp.msgId) ? rxpRow() : null;
    if (!row) closeReactPop(); else { row.classList.add('rxp-hl'); positionReactPop(); }
  }
  if (miState.open) renderMsgInfo();
}

// =====================================================================
// Message info (hold a message → ⋯ → Info): sent / delivered / read times, and who read it in groups
//   per-message stamps written by the receiver's app:  deliveredTo.{uid}  and  readBy.{uid}
// =====================================================================
const hasKey = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const miState = { open: false, chatId: '', msgId: '' };
const miFetching = new Set();
const miWhen = (ts) => ts ? dayLabel(ts) + ', ' + bubbleTime(ts) : '';
function miName(uid) {
  if (state.me && uid === state.me.uid) return 'You';
  const c = contacts[uid];
  return contactNicknames[uid] || (c && c.name) || 'Unknown user';
}
function miAvatar(uid) {
  const c = state.me && uid === state.me.uid ? state.me : contacts[uid];
  const src = c && c.photo ? safeMediaSrc(c.photo, 'image') : '';
  return '<span class="mi-av">' + (src ? '<img src="' + src + '" alt="">' : escapeHTML(initials(miName(uid)))) + '</span>';
}
function openMsgInfo(chatId, msgId) {
  const m = findMsg(chatId, msgId);
  if (!m || m.system) return;
  miState.open = true; miState.chatId = chatId; miState.msgId = msgId;
  renderMsgInfo();
  showModal('msgInfoModal');
}
function closeMsgInfo() { if (!miState.open) return; miState.open = false; hideModal('msgInfoModal'); }
function renderMsgInfo() {
  const m = findMsg(miState.chatId, miState.msgId), chat = chats[miState.chatId];
  if (!m || !chat || !state.me) { closeMsgInfo(); return; }
  const me = state.me.uid, sender = m.from, da = chat.deliveredAt || {};
  const others = (chat.participants || []).filter(u => u !== sender);
  const info = others.map(u => {
    const readKey = hasKey(m.readBy, u);
    const rt = tsOrZero(m.readBy && m.readBy[u]) || (readKey ? Date.now() : 0);
    const read = readKey || (!chat.isGroup && m.status === 'read');
    const dt = tsOrZero(m.deliveredTo && m.deliveredTo[u]);
    const delivered = dt > 0 || read || tsOrZero(da[u]) >= m.ts;
    return { u, rt, read, dt, delivered };
  });
  others.concat([sender]).filter(u => u && u !== me && !contacts[u] && !miFetching.has(u)).forEach(u => {
    miFetching.add(u);
    getDoc(doc(db, 'veloUsers', u)).then(s => { if (s.exists() && !contacts[u]) { contacts[u] = Object.assign({ id: u }, s.data()); if (miState.open) renderMsgInfo(); } }).catch(() => {});
  });
  const row = (label, val, on) => '<div class="mi-row' + (on === false ? ' off' : '') + '"><span class="mi-l">' + label + '</span><span class="mi-v">' + escapeHTML(val) + '</span></div>';
  const person = (x, when) => '<div class="mi-p">' + miAvatar(x.u) + '<span class="mi-pn">' + escapeHTML(miName(x.u)) + '</span><span class="mi-pt">' + escapeHTML(when) + '</span></div>';
  const sect = (title, list, empty) => '<div class="mi-sec"><div class="mi-st">' + title + '</div>' + (list.length ? list.join('') : '<div class="mi-none">' + empty + '</div>') + '</div>';
  let html = row('Sent', miWhen(m.ts) + (sender !== me ? ' · ' + miName(sender) : ''));
  if (!chat.isGroup) {
    const x = info[0];
    if (x) {
      html += row('Delivered', x.dt ? miWhen(x.dt) : x.delivered ? 'Delivered' : 'Not delivered yet', x.delivered);
      html += row('Read', x.rt ? miWhen(x.rt) : x.read ? 'Read' : 'Not read yet', x.read);
    }
  } else if (info.length) {
    const rd = info.filter(x => x.read).sort((a, b) => a.rt - b.rt);
    const dl = info.filter(x => !x.read && x.delivered);
    const st = info.filter(x => !x.delivered);
    html += sect('Read by ' + rd.length + ' of ' + info.length, rd.map(x => person(x, x.rt ? miWhen(x.rt) : '')), 'No one has read this yet');
    if (dl.length) html += sect('Delivered to', dl.map(x => person(x, x.dt ? miWhen(x.dt) : '')), '');
    if (st.length) html += sect('Not delivered yet', st.map(x => person(x, '')), '');
  }
  byId('miMsg').textContent = (previewText(m) || '').slice(0, 240);
  byId('miBody').innerHTML = html;
}
byId('miClose').addEventListener('click', closeMsgInfo);
byId('msgInfoModal').addEventListener('click', (e) => { if (e.target.id === 'msgInfoModal') closeMsgInfo(); });
byId('actInfo').addEventListener('click', () => {
  if (!state.longPressMsg) return;
  const { chatId, msgId } = state.longPressMsg;
  closeOpenSheet();
  openMsgInfo(chatId, msgId);
});

// ---------- delivery / read stamps (per message) ----------
let rcptExtras = true;           // flips to false if Firestore rules refuse the extra fields (read ticks keep working)
const rcptBusy = new Set();
async function stampRead(chatId, m) {
  const me = state.me.uid, key = chatId + '/' + m.id, ref = doc(db, 'chats', chatId, 'messages', m.id);
  if (rcptBusy.has(key)) return;
  rcptBusy.add(key);
  try {
    if (rcptExtras) {
      const f = { status: 'read', ['readBy.' + me]: serverTimestamp() };
      if (!hasKey(m.deliveredTo, me)) f['deliveredTo.' + me] = serverTimestamp();
      try { await updateDoc(ref, f); return; } catch (e) { if (e && e.code === 'permission-denied') rcptExtras = false; }
    }
    try { await updateDoc(ref, { status: 'read' }); } catch (e) {}
  } finally { rcptBusy.delete(key); }
}
async function stampDeliveredMsgs(chatId, sinceMs) {
  if (!rcptExtras || !state.me) return;
  const me = state.me.uid;
  try {
    const snap = await getDocs(query(collection(db, 'chats', chatId, 'messages'), orderBy('ts', 'desc'), limit(8)));
    for (const d of snap.docs) {
      const x = d.data();
      if (x.system || x.from === me || x.status === 'read' || hasKey(x.deliveredTo, me)) continue;
      if (tsOrZero(x.ts) && tsOrZero(x.ts) <= sinceMs) continue;
      const key = 'd/' + chatId + '/' + d.id;
      if (rcptBusy.has(key)) continue;
      rcptBusy.add(key);
      try { await updateDoc(d.ref, { ['deliveredTo.' + me]: serverTimestamp() }); }
      catch (e) { if (e && e.code === 'permission-denied') rcptExtras = false; }
      finally { rcptBusy.delete(key); }
    }
  } catch (e) {}
}

/* belt and braces for browsers without overflow:clip — the app frame itself must never scroll */
(() => { const sh = byId('appShell'); if (sh) sh.addEventListener('scroll', () => { if (sh.scrollTop || sh.scrollLeft) { sh.scrollTop = 0; sh.scrollLeft = 0; } }); })();

// =====================================================================
// ONESIGNAL — browser push from user to user
//   • the browser subscribes through OneSignal and is linked to the account (external id = uid)
//   • when a message is sent, addDoc() (top of this file) tells the server, which pushes to the other person
//   • tapping a notification opens that chat
// =====================================================================
async function apiCall(path, payload) {
  const u = auth.currentUser;
  if (!u) { const e = new Error('Please sign in again.'); e.code = 'unauthorized'; throw e; }
  const token = await u.getIdToken();
  let res;
  try {
    res = await fetch(API_BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(Object.assign({ app: APP_KIND }, payload)) });
  } catch (err) { const e = new Error("Can't reach the " + APP_NAME + ' server — check your connection.'); e.code = 'network'; throw e; }
  let data = {}; try { data = await res.json(); } catch (err) { /* empty body */ }
  if (!res.ok || data.ok === false) {
    const e = new Error(data.message || (res.status === 404 ? 'The Velo server is not set up yet.' : 'Something went wrong. Please try again.'));
    e.code = data.error || (res.status === 404 ? 'no_server' : 'http_' + res.status); e.data = data; throw e;
  }
  return data;
}

const push = { os: null, ready: false, failed: '', loggedIn: '' };
let pendingOpenChat = '', pendingOpenAt = 0;
try { pendingOpenChat = new URLSearchParams(location.search).get('openchat') || ''; if (pendingOpenChat) pendingOpenAt = Date.now(); } catch (e) { /* ignore */ }

(function initOneSignal() {
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  const base = new URL(document.baseURI).pathname;                          // '/' or '/velo/'
  window.OneSignalDeferred.push(async function (OneSignal) {
    try {
      await OneSignal.init({
        appId: ONESIGNAL_APP_ID,
        serviceWorkerPath: base.replace(/^\//, '') + 'OneSignalSDKWorker.js',
        serviceWorkerParam: { scope: base },
        allowLocalhostAsSecureOrigin: true,
        notifyButton: { enable: false },
        notificationClickHandlerMatch: 'origin',
        notificationClickHandlerAction: 'focus',
      });
      push.os = OneSignal; push.ready = true;
      OneSignal.Notifications.addEventListener('click', onPushClick);
      OneSignal.Notifications.addEventListener('foregroundWillDisplay', onPushForeground);
      OneSignal.Notifications.addEventListener('permissionChange', () => { pushLogin(); refreshPushUI(); });
      OneSignal.User.PushSubscription.addEventListener('change', () => refreshPushUI());
      pushLogin();
    } catch (e) { push.failed = String((e && e.message) || e || 'init failed'); console.warn('OneSignal:', push.failed); }
    refreshPushUI();
  });
  setTimeout(() => { if (!push.ready && !push.failed) { push.failed = 'The OneSignal script did not load.'; refreshPushUI(); } }, 10000);
})();
function pushLogin() {
  if (!push.ready || !state.me || push.loggedIn === state.me.uid) return;
  push.loggedIn = state.me.uid;
  try { Promise.resolve(push.os.login(state.me.uid)).catch(() => {}); } catch (e) { /* ignore */ }
}
function pushLogout() {
  try { localStorage.removeItem('velo:warm'); } catch (e) { /* ignore */ }
  const was = push.loggedIn; push.loggedIn = '';
  if (!push.ready || !was) return;
  try { Promise.resolve(push.os.logout()).catch(() => {}); } catch (e) { /* ignore */ }
}
function pushActive() {
  try { return !!(push.ready && push.os.Notifications.permission && push.os.User.PushSubscription.optedIn); } catch (e) { return false; }
}
function onPushForeground(event) {
  try {
    const d = (event && event.notification && event.notification.additionalData) || {};
    if (d.type === 'otp') return;                                              // a verification code is always shown
    if (!document.hidden && document.hasFocus()) event.preventDefault();       // the app is open in front → the in-app toast already covers it
  } catch (e) { /* ignore */ }
}
function onPushClick(event) {
  try {
    const d = (event && event.notification && event.notification.additionalData) || {};
    if (d.chatId) { pendingOpenChat = d.chatId; pendingOpenAt = Date.now(); tryOpenPending(); }
    if (d.type === 'call' && d.callId) openCallFromPush(String(d.callId), 0);
  } catch (e) { /* ignore */ }
}
// A call push was tapped / answered from a notification: show the ringing screen (and answer it if asked).
async function openCallFromPush(callId, tries, autoAnswer, quiet) {
  try {
    if (!state.me) { if (tries < 60) setTimeout(() => openCallFromPush(callId, tries + 1, autoAnswer, quiet), 500); return; }
    if (callSt.id === callId && callSt.role) { if (autoAnswer && callSt.role === 'callee' && !callSt.accepted) byId('callAcceptBtn').click(); return; }
    if (callSt.id || callSt.role) return;                                    // another call screen is already up
    const s = await getDoc(doc(db, 'calls', callId));
    const d = s.exists() ? s.data() : null;
    if (d && d.to !== state.me.uid) return;
    if (d && d.status === 'ringing' && Date.now() - tsMillis(d.createdAt) < 90000) {
      incomingCall(callId, d);
      if (autoAnswer) {
        let n = 0;
        const iv = setInterval(() => {
          n++;
          if (callSt.id === callId && callSt.role === 'callee' && !callSt.accepted && !byId('callScreen').classList.contains('hidden')) { clearInterval(iv); byId('callAcceptBtn').click(); }
          else if (n > 80) clearInterval(iv);
        }, 100);
      }
    } else if (!quiet) toast('That call has already ended');
  } catch (e) { /* ignore */ }
}
// Decline pressed on the call notification: tell the caller, then go back to what the person was doing.
async function veloDeclineCall(callId, tries) {
  try {
    if (!state.me) { if (tries < 60) setTimeout(() => veloDeclineCall(callId, tries + 1), 500); return; }
    if (callSt.id === callId && callSt.role) endCall('user');
    else await updateDoc(doc(db, 'calls', callId), { status: 'declined' });
  } catch (e) { /* ignore */ }
  try { if (window.VeloAndroid && (!callSt.id || callSt.id === callId)) window.VeloAndroid.minimize(); } catch (e) { /* ignore */ }
}
window.veloHandleNativeCall = function (c) {
  try {
    if (!c || !c.id) return;
    const id = String(c.id);
    if (c.action === 'decline') veloDeclineCall(id, 0);
    else openCallFromPush(id, 0, c.action === 'answer', c.action === 'ring');
  } catch (e) { /* ignore */ }
};
if (window.__veloPendingCall) { const pc = window.__veloPendingCall; window.__veloPendingCall = null; window.veloHandleNativeCall(pc); }
// Keep the Velo server (and the phone's connection to it) awake while the app is open, so messages and calls are pushed with no cold-start or connection delay.
(function veloWarmServer() {
  let last = 0;
  const ping = () => {
    const now = Date.now(); if (now - last < 20000) return; last = now;
    // The same kind of request the real push makes (same headers) → also opens the connection and fills the browser's CORS pre-check cache.
    const w = (path) => { try { fetch(API_BASE + path, { method: 'POST', mode: 'cors', cache: 'no-store', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer warm' }, body: '{"warm":true}' }).catch(() => {}); } catch (e) { /* ignore */ } };
    w('/api/notify'); w('/api/call-notify');
  };
  window.veloWarm = ping;
  setTimeout(ping, 2500);
  setInterval(() => { if (!document.hidden) ping(); }, 170000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ping(); });
  document.addEventListener('input', (e) => { if (e.target && e.target.id === 'msgInput') ping(); }, true);
})();
function tryOpenPending() {
  if (!pendingOpenChat || !state.me) return;
  if (Date.now() - pendingOpenAt > 60000) { pendingOpenChat = ''; return; }
  const id = pendingOpenChat;
  if (!chats[id]) return;                                                      // chats are still loading — tried again after every load
  pendingOpenChat = '';
  try { if (/[?&]openchat=/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* ignore */ }
  openChat(id);
}
function pushAfterAdd(ref, res, data) {
  try { const seen = (window.__veloPushed = window.__veloPushed || new Set()); if (res && res.id) { if (seen.has(res.id)) return; seen.add(res.id); if (seen.size > 200) seen.delete(seen.values().next().value); } } catch (e) { /* ignore */ }
  if (!state.me || !data || data.system || data.imported || data.from !== state.me.uid) return;
  const m = /^chats\/([^/]+)\/messages$/.exec((ref && ref.path) || '');
  if (!m || !res || !res.id) return;
  const chat = chats[m[1]];
  if (chat && (chat.participants || []).length < 2) return;                    // "My Note" has nobody to notify
  apiCall('/api/notify', { chatId: m[1], messageId: res.id, to: chat ? (chat.participants || []).filter(p => p !== state.me.uid) : undefined, appUrl: new URL('.', document.baseURI).href }).catch(() => { try { window.__veloPushed.delete(res.id); } catch (e) { /* ignore */ } });   // if it failed (offline), the call after the message is saved tries again
}
function refreshPushUI() {
  const row = byId('pushStatus'), txt = byId('pushStatusTxt'), tg = byId('toggleBrowserNotifs');
  if (!row || !txt) return;
  let cls = 'off', msg;
  if (!('Notification' in window)) { cls = 'bad'; msg = "This browser can't show push notifications."; }
  else if (Notification.permission === 'denied') { cls = 'bad'; msg = 'Blocked in your browser settings — allow notifications for this site, then switch this on again.'; }
  else if (push.failed && /only be used on/i.test(push.failed)) { cls = 'bad'; msg = 'Browser push is tied to the website set in OneSignal, so on this website alerts show while ' + APP_NAME + ' is open.'; }
  else if (push.failed) { cls = 'bad'; msg = 'Push is not set up for this website yet, so alerts only show while ' + APP_NAME + ' is open.'; }
  else if (!push.ready) { cls = 'wait'; msg = 'Getting push ready…'; }
  else if (pushActive()) { cls = 'on'; msg = 'On — new messages reach you even when ' + APP_NAME + ' is closed.'; }
  else { msg = 'Off — switch on to get message alerts when ' + APP_NAME + ' is closed.'; }
  row.className = 'push-status ' + cls; txt.textContent = msg;
  if (tg) tg.checked = push.ready ? pushActive() : localStorage.getItem('velo:browserNotifs') === '1';
}
async function enablePush() {
  if (!('Notification' in window)) { toast("This browser can't show notifications."); return false; }
  if (push.ready) {
    try {
      if (!push.os.Notifications.permission) await push.os.Notifications.requestPermission();
      if (push.os.Notifications.permission) {
        await push.os.User.PushSubscription.optIn(); pushLogin();
        localStorage.setItem('velo:browserNotifs', '1'); refreshPushUI(); toast('Push notifications are on'); return true;
      }
    } catch (e) { console.warn('push', e); }
    refreshPushUI(); toast('Notifications were blocked in the browser'); return false;
  }
  try {                                                                        // OneSignal unavailable → plain in-page alerts (only while the app is open)
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications were blocked in the browser'); return false; }
    localStorage.setItem('velo:browserNotifs', '1'); toast('Alerts on — they show while ' + APP_NAME + ' is open'); return true;
  } catch (e) { return false; }
}
async function disablePush() {
  try { if (push.ready) await push.os.User.PushSubscription.optOut(); } catch (e) { /* ignore */ }
  localStorage.setItem('velo:browserNotifs', '0'); refreshPushUI(); toast('Push notifications are off');
}
function pushMaybeAsk() {                                                      // once a week at most, only while the browser hasn't been asked yet
  if (!state.me || !push.ready || !('Notification' in window) || Notification.permission !== 'default') return;
  const k = 'velo:pushAsked:' + state.me.uid;
  if (Date.now() - Number(localStorage.getItem(k) || 0) < 7 * 86400e3) return;
  if (byId('passwordGateModal').classList.contains('show') || fp.open || byId('confirmModal').classList.contains('show')) return;
  localStorage.setItem(k, String(Date.now()));
  confirmAction('Turn on notifications?', 'Get a push alert when someone messages you — even when ' + APP_NAME + ' is closed.', () => { enablePush(); }, 'Turn On', true);
}
// remember muted chats on the account, so the server doesn't push them (and the mute survives a reload)
function syncMuted(chat) {
  if (!state.me || !chat) return;
  const list = (state.me.mutedChats || []).filter(x => x !== chat.id);
  state.me.mutedChats = chat.muted ? [...list, chat.id] : list;
  updateDoc(doc(db, 'veloUsers', state.me.uid), { mutedChats: chat.muted ? arrayUnion(chat.id) : arrayRemove(chat.id) }).catch(() => {});
}
byId('toggleBrowserNotifs').addEventListener('change', async (e) => {
  if (!e.target.checked) { await disablePush(); return; }
  if (!(await enablePush())) e.target.checked = false;
});
byId('toggleBrowserNotifs').checked = localStorage.getItem('velo:browserNotifs') === '1';
refreshPushUI();

// =====================================================================
// FORGOT PASSWORD + PHONE VERIFICATION — one-time code sent by the server through OneSignal
//   details (Velo ID + phone) → 4-digit code → verified.
//   Everything typed is kept (this browser + the server) until the verification really finishes.
// =====================================================================
const fp = { open: false, data: null, step: 'details', busy: false, timer: 0, syncing: false, saveT: 0 };
const FP_LOCK_TXT = ['20-minute', '1-hour', '1-day'];
const FP_STEPS = { details: 'fpStepDetails', otp: 'fpStepOtp', done: 'fpStepDone' };
const FP_LOCK_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const fpKey = () => 'velo:fp:' + (state.me ? state.me.uid : '');
function fpLoad() { try { const d = JSON.parse(localStorage.getItem(fpKey()) || 'null'); return d && d.v === 1 ? d : null; } catch (e) { return null; } }
function fpSave() { try { if (fp.data) { fp.data.updatedAt = Date.now(); localStorage.setItem(fpKey(), JSON.stringify(fp.data)); } } catch (e) { /* ignore */ } }
function fpClear() { try { localStorage.removeItem(fpKey()); } catch (e) { /* ignore */ } fp.data = null; }
const fpNow = () => Date.now() + ((fp.data && fp.data.offset) || 0);
const fp2 = (n) => String(n).padStart(2, '0');
function fpClock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h > 0 ? h + ':' + fp2(m) + ':' + fp2(s % 60) : m + ':' + fp2(s % 60);
}
function fpMask(p) {
  const m = String(p || '').trim().match(/^(\+\d{1,3})\s+(\d+)$/);
  return m ? m[1] + ' ' + '•'.repeat(Math.max(0, m[2].length - 3)) + m[2].slice(-3) : String(p || '');
}
function fpDMY(ms) { const d = new Date(ms || Date.now()); return fp2(d.getDate()) + '/' + fp2(d.getMonth() + 1) + '/' + d.getFullYear(); }
function fpSplitPhone(p) {
  const m = String(p || '').trim().match(/^(\+\d{1,3})\s+(.*)$/);
  return m ? { ccode: m[1], digits: cleanPhone(m[2], ccInfo(m[1])) } : { ccode: '', digits: '' };
}
function fpDefaultCc() {
  try { const r = JSON.parse(localStorage.getItem('velo:region') || 'null'); if (r && r.code) return r.code; } catch (e) { /* ignore */ }
  return COUNTRIES[0].c;
}
function fpErr(which, msg) {
  const el = byId('fpErr' + which); if (!el) return;
  el.textContent = msg || ''; el.classList.toggle('show', !!msg);
}
function fpBusy(on, btnId) {
  fp.busy = on;
  const b = byId(btnId); if (b) { b.classList.toggle('loading', on); b.disabled = on; }
}
function fpEmailText(id, email) {                                              // an address wraps after the "@", never in the middle of a word
  const el = byId(id), e = String(email || '');
  el.textContent = '';
  if (!e) { el.textContent = '—'; return; }
  const at = e.indexOf('@');
  if (at < 1) { el.textContent = e; return; }
  el.appendChild(document.createTextNode(e.slice(0, at + 1))); el.appendChild(document.createElement('wbr')); el.appendChild(document.createTextNode(e.slice(at + 1)));
}
function fpPaint() {
  const d = fp.data || {}, verifyOnly = d.purpose === 'verify', dn = d.done || {};
  const title = verifyOnly ? 'Verify Your Phone Number' : 'Forgot Your Password?';
  byId('fpTitleD').textContent = title; byId('fpTitleO').textContent = title;
  fpEmailText('fpEmailD', d.email); fpEmailText('fpEmailO', d.email);
  byId('fpIdO').textContent = d.veloId || '—'; byId('fpPhoneO').textContent = d.phone || '—';
  byId('fpNameX').textContent = dn.name || '—'; fpEmailText('fpEmailX', dn.email);
  byId('fpPhoneX').textContent = dn.phone || '—'; byId('fpDateX').textContent = dn.verifiedAt ? fpDMY(dn.verifiedAt) : '—';
  byId('fpAppName').textContent = APP_NAME;
  const sent = d.sentAt && d.step === 'otp';
  const dl = d.delivery || {}, em = d.emailTo || dl.emailTo || 'your Google email', emailMode = dl.emailTo ? (dl.email || 'off') : 'off';
  const newNumber = verifyOnly && state.me && !state.me.phone;
  const savedNote = newNumber ? 'Once you enter it, the number is saved to your account.' : '';
  let pre;                                                                       // before anything is sent: where will the code go?
  if (emailMode === 'only') pre = newNumber ? 'We will email a 4-digit code to ' + em + '. ' + savedNote : 'The verification OTP will be emailed to ' + em + '.';
  else if (emailMode === 'also') pre = newNumber ? 'We will text a 4-digit code to this number and email it to ' + em + '. ' + savedNote : 'The verification OTP will be sent to the phone number saved in your account and emailed to ' + em + '.';
  else pre = (newNumber ? 'We will text a 4-digit code to this number. ' + savedNote : 'The verification OTP will be sent to the phone number saved in your account.') + (emailMode === 'fallback' ? ' If the text can\u2019t be sent, we will email ' + em + '.' : '');
  byId('fpNoteD').textContent = pre;
  byId('fpNoteO').textContent = !sent ? pre
    : d.channel === 'push' ? 'Your code was sent as a notification to the devices signed in to your account.'
    : d.channel === 'email' ? 'A 4-digit code was emailed to ' + em + '. Check your inbox (and Spam).'
    : d.channel === 'sms+email' ? 'A 4-digit code was sent by text message to ' + fpMask(d.phone) + ' and emailed to ' + em + '.'
    : 'A 4-digit code was sent by text message to ' + fpMask(d.phone) + '.';
}
function fpShow(step) {
  fp.step = step;
  if (fp.data) { fp.data.step = step; fpSave(); }
  Object.keys(FP_STEPS).forEach(k => byId(FP_STEPS[k]).classList.toggle('on', k === step));
  byId('fpScroll').scrollTop = 0;
  fpPaint(); fpTick();
  if (step === 'details') setTimeout(() => { const f = byId('fpVeloId'); if (!f.value) f.focus(); }, 380);
  if (step === 'otp') fpFocusOtp(true);
}
function fpFields(to) {                                                        // typed fields ⇄ saved state
  const d = fp.data; if (!d) return;
  if (to === 'screen') {
    byId('fpVeloId').value = d.veloId || ''; byId('fpCc').value = d.ccode || fpDefaultCc();
    if (byId('fpCc').value !== (d.ccode || fpDefaultCc())) byId('fpCc').selectedIndex = 0;
    byId('fpPhone').value = d.digits || '';
    byId('fpPhone').dispatchEvent(new Event('input'));
  } else {
    const cc = byId('fpCc').value, info = ccInfo(cc);
    d.veloId = byId('fpVeloId').value.replace(/\D/g, '').slice(0, 5); d.ccode = cc; d.digits = cleanPhone(byId('fpPhone').value, info);
    d.phone = d.digits ? cc + ' ' + d.digits : '';
  }
}
function fpDraft() { if (fp.step !== 'details' || !fp.data) return; fpFields('state'); clearTimeout(fp.saveT); fp.saveT = setTimeout(fpSave, 250); }
function fpOpen(purpose) {
  if (!state.me) return;
  let d = fpLoad();
  if (!d || d.purpose !== purpose) {
    d = { v: 1, purpose, step: 'details', email: '', veloId: '', ccode: '', digits: '', phone: '', resend: null, offset: 0, channel: '', sentAt: 0, done: null };
    if (purpose === 'verify') {                                                // already signed in and unlocked → save typing
      const sp = fpSplitPhone(state.me.phone);
      d.veloId = state.me.veloId || ''; d.ccode = sp.ccode; d.digits = sp.digits; d.phone = sp.digits ? sp.ccode + ' ' + sp.digits : '';
    }
  }
  d.email = state.me.email || (auth.currentUser && auth.currentUser.email) || d.email || '';
  fp.data = d; fp.open = true;
  fpFields('screen'); fpErr('D', ''); fpErr('O', '');
  const flow = byId('fpFlow'); flow.setAttribute('aria-hidden', 'false'); flow.classList.add('open');
  fpClearBoxes();
  fpShow(d.step === 'otp' || d.step === 'done' ? d.step : 'details');
  clearInterval(fp.timer); fp.timer = setInterval(fpTick, 1000);
  fpSync();
}
function fpCloseUI() {
  fp.open = false; clearInterval(fp.timer); fp.timer = 0;
  const flow = byId('fpFlow'); flow.classList.remove('open'); flow.setAttribute('aria-hidden', 'true');
  Object.keys(FP_STEPS).forEach(k => byId(FP_STEPS[k]).classList.remove('on'));
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
function fpApply(r) {
  const d = fp.data; if (!d || !r) return;
  if (r.resend) d.resend = r.resend;
  if (r.now) d.offset = r.now - Date.now();
  if (r.channel) { d.channel = r.channel; d.emailTo = r.emailTo || ''; }
  fpSave();
}
async function fpSync() {                                                      // bring the saved copy in line with the server
  if (fp.syncing || !fp.data) return; fp.syncing = true;
  try {
    const r = await apiCall('/api/otp', { action: 'status' });
    const d = fp.data; if (!d) return;
    d.resend = r.resend; d.offset = r.now - Date.now(); if (r.delivery) d.delivery = r.delivery;
    if (r.phone && state.me) { state.me.phoneVerified = r.phone.verified; if (r.phone.verifiedAt) state.me.phoneVerifiedAt = { toMillis: () => r.phone.verifiedAt }; refreshVerifyPhoneUI(); }
    const p = r.pending;
    if (d.step === 'otp') {
      if (!p || p.purpose !== d.purpose) { fpShow('details'); fpErr('D', 'Please send a new code to continue.'); }
      else if (!p.codeLive) fpErr('O', 'That code has expired — tap Resend to get a new one.');
    } else if (d.step === 'details' && p && p.purpose === d.purpose && !d.veloId && !d.digits) {   // started in another browser → pick it up
      const sp = fpSplitPhone(p.phone);
      d.veloId = p.veloId; d.ccode = sp.ccode; d.digits = sp.digits; d.phone = p.phone; fpFields('screen');
      if (p.step === 'otp') { d.sentAt = p.startedAt || Date.now(); fpShow('otp'); }
    }
    fpSave(); fpPaint(); fpTick();
  } catch (e) { /* offline or server not deployed: keep what is saved */ } finally { fp.syncing = false; }
}
function fpHandleErr(e, which) {
  const d = fp.data, rd = (e && e.data) || {};
  if (e && (e.code === 'locked' || e.code === 'wait') && d) {
    d.resend = Object.assign({}, d.resend || {}, e.code === 'locked' ? { lockedUntil: rd.retryAt } : { nextAt: rd.retryAt }); fpSave(); fpTick();
    fpErr(which, e.code === 'locked' ? 'Too many codes requested. Try again in ' + fpClock(rd.retryAt - fpNow()) + '.' : 'Please wait a few seconds before asking for another code.');
    return;
  }
  if (e && e.code === 'details_locked') { fpErr(which, 'Too many wrong details. Try again in ' + fpClock((rd.retryAt || 0) - fpNow()) + '.'); return; }
  if (e && e.code === 'bad_details') {
    const n = rd.attemptsLeft;
    fpErr(which, "Those details don't match this account." + (rd.retryAt ? ' Try again in ' + fpClock(rd.retryAt - fpNow()) + '.' : n <= 2 ? ' ' + n + (n === 1 ? ' try' : ' tries') + ' left.' : ''));
    return;
  }
  if (e && e.code === 'no_pending') { fpShow('details'); fpErr('D', e.message); return; }
  if (e && e.code === 'unauthorized') { fpErr(which, 'Your sign-in expired — log in again and retry.'); return; }
  fpErr(which, (e && e.message) || 'Something went wrong. Please try again.');
}
async function fpNext() {
  if (fp.busy || !fp.data) return;
  fpFields('state');
  const d = fp.data, info = ccInfo(d.ccode);
  if (!/^\d{5}$/.test(d.veloId)) { fpErr('D', 'Enter your 5-digit Velo ID.'); return; }
  if (d.digits.length < info.min) { fpErr('D', 'Enter your full phone number (' + phoneLenText(info) + ' digits, no leading 0).'); return; }
  fpErr('D', ''); fpSave();                                                    // saved the moment "Next" is tapped
  fpBusy(true, 'fpNext');
  try {
    const r = await apiCall('/api/otp', { action: 'start', purpose: d.purpose, veloId: d.veloId, phone: d.phone });
    fpApply(r); d.sentAt = Date.now(); fpSave();
    fpClearBoxes(); fpShow('otp');
    if (!r.reused) toast(d.channel === 'push' ? 'Code sent as a notification' : d.channel === 'email' ? 'Code sent to your email' : d.channel === 'sms+email' ? 'Code sent by text message and email' : 'Code sent by text message');
  } catch (e) { fpHandleErr(e, 'D'); } finally { fpBusy(false, 'fpNext'); }
}
const fpBoxes = () => Array.from(byId('fpOtp').children);
const fpCode = () => fpBoxes().map(i => i.value).join('');
function fpClearBoxes() { fpBoxes().forEach(i => { i.value = ''; i.classList.remove('filled'); }); const o = byId('fpOtp'); o.classList.remove('bad', 'good', 'busy'); }
function fpFocusOtp(first) { const b = fpBoxes(); const t = first ? (b.find(i => !i.value) || b[3]) : b[0]; setTimeout(() => { try { t.focus(); } catch (e) { /* ignore */ } }, 420); }
function fpFill(digits) {
  const b = fpBoxes(), s = String(digits).replace(/\D/g, '').slice(0, 4);
  b.forEach((x, k) => { x.value = s[k] || ''; x.classList.toggle('filled', !!x.value); });
  byId('fpOtp').classList.remove('bad'); fpErr('O', '');
  if (s.length === 4) fpVerify(); else b[Math.min(s.length, 3)].focus();
}
function fpTick() {
  const d = fp.data;
  if (!fp.open || !d || fp.step !== 'otp') return;
  const rs = d.resend || {}, now = fpNow();
  const btn = byId('fpResendBtn'), wrap = byId('fpResend'), txt = byId('fpResendTxt'), meta = byId('fpMeta');
  if (rs.lockedUntil && rs.lockedUntil > now) {
    wrap.classList.add('lock'); btn.hidden = true;
    txt.innerHTML = FP_LOCK_SVG + ' Too many requests — try again in <b>' + fpClock(rs.lockedUntil - now) + '</b>';
    meta.textContent = 'The last code we sent still works until it expires.';
    return;
  }
  if (rs.lockedUntil && !fp.syncing && Date.now() - (fp.lastTry || 0) > 10000) { fp.lastTry = Date.now(); fpSync(); }   // the break is over → fetch the fresh allowance
  wrap.classList.remove('lock'); btn.hidden = false; txt.textContent = "Didn't receive the OTP?";
  const wait = rs.nextAt && rs.nextAt > now;
  btn.disabled = !!wait || fp.busy;
  btn.textContent = wait ? 'Resend in ' + fpClock(rs.nextAt - now) : 'Resend';
  meta.textContent = rs.limit ? rs.left + (rs.left === 1 ? ' resend' : ' resends') + ' left before a ' + FP_LOCK_TXT[Math.min(rs.stage || 0, 2)] + ' break' : '';
}
async function fpResend() {
  if (fp.busy || !fp.data) return;
  fp.busy = true; byId('fpResendBtn').disabled = true;
  try {
    const r = await apiCall('/api/otp', { action: 'resend' });
    fpApply(r); fp.data.sentAt = Date.now(); fpSave();
    fpClearBoxes(); fpErr('O', ''); fpPaint(); fpFocusOtp(false);
    toast('A new code is on its way');
  } catch (e) { fpHandleErr(e, 'O'); } finally { fp.busy = false; fpTick(); }
}
async function fpVerify() {
  if (fp.busy || !fp.data) return;
  const code = fpCode(), otp = byId('fpOtp');
  if (code.length < 4) { fpErr('O', 'Enter the 4-digit code.'); otp.classList.remove('bad'); void otp.offsetWidth; otp.classList.add('bad'); return; }
  fpErr('O', ''); otp.classList.add('busy'); fpBusy(true, 'fpVerify');
  try {
    const r = await apiCall('/api/otp', { action: 'verify', code });
    const d = fp.data, p = r.profile || {};
    otp.classList.remove('busy'); otp.classList.add('good');
    d.done = { name: p.name || (state.me && state.me.name) || '', email: p.email || d.email, phone: p.phone || d.phone, verifiedAt: r.verifiedAt || Date.now() };
    d.veloId = ''; d.digits = ''; d.phone = ''; d.resend = null; d.sentAt = 0; fpSave();   // the typed details have done their job
    if (state.me) { state.me.phoneVerified = true; state.me.phoneVerifiedFor = canonPhone(p.phone || ''); state.me.phoneVerifiedAt = { toMillis: () => d.done.verifiedAt }; if (p.phone && !state.me.phone) state.me.phone = p.phone; }
    refreshVerifyPhoneUI();
    setTimeout(() => { fpShow('done'); }, 700);
  } catch (e) {
    otp.classList.remove('busy');
    if (e && e.code === 'wrong_code') {
      const n = (e.data && e.data.attemptsLeft) || 0;
      fpErr('O', n > 0 ? "That code isn't right — " + n + (n === 1 ? ' try' : ' tries') + ' left.' : 'Too many wrong codes. Tap Resend to get a new one.');
    } else if (e && (e.code === 'expired' || e.code === 'no_code')) fpErr('O', e.message);
    else fpHandleErr(e, 'O');
    otp.classList.remove('bad'); void otp.offsetWidth; otp.classList.add('bad');
    setTimeout(() => { fpClearBoxes(); fpBoxes()[0].focus(); }, 520);
  } finally { fpBusy(false, 'fpVerify'); }
}
async function fpEdit() {
  if (fp.busy) return;
  fpFields('screen'); fpShow('details');
  apiCall('/api/otp', { action: 'edit' }).then(r => { fpApply(r); }).catch(() => {});
}
function fpConfirm() {
  const purpose = fp.data ? fp.data.purpose : 'reset';
  fpClear(); fpCloseUI();
  if (purpose === 'reset') {
    localStorage.removeItem(pwKey()); localStorage.removeItem(askKey());
    refreshPasswordUI(); hideModal('passwordGateModal');
    const cb = gateOnSuccess; gateOnSuccess = null;
    toast('Verified — your app password was removed. Set a new one in Settings → Privacy.');
    if (cb) cb();
  } else { refreshVerifyPhoneUI(); toast('Phone number verified'); }
}
function isPhoneVerified() {
  const m = state.me; if (!m || !m.phoneVerified) return false;
  return !m.phoneVerifiedFor || m.phoneVerifiedFor === canonPhone(m.phone);
}
function refreshVerifyPhoneUI() {
  const t = byId('verifyPhoneTitle'), s = byId('verifyPhoneSub'); if (!t || !s || !state.me) return;
  if (isPhoneVerified()) {
    const at = state.me.phoneVerifiedAt && typeof state.me.phoneVerifiedAt.toMillis === 'function' ? state.me.phoneVerifiedAt.toMillis() : 0;
    t.textContent = 'Phone Number Verified'; s.textContent = (at ? 'Verified on ' + fpDMY(at) + ' · ' : '') + state.me.phone;
  } else {
    t.textContent = 'Verify Phone Number';
    s.textContent = state.me.phone ? 'Confirm ' + state.me.phone + ' with a one-time code' : 'Add and confirm your number with a one-time code';
  }
}
async function fpResume() {                                                    // after a reload: show the half-finished verification again
  if (!state.me || fp.open) return;
  const d = fpLoad(); if (!d) return;
  if (d.purpose === 'reset' && !hasPassword()) { fpClear(); return; }          // nothing left to reset
  if (d.step === 'done' || d.step === 'otp' || d.veloId || d.digits) fpOpen(d.purpose);
}
// wiring
buildCountrySelect(byId('fpCc'));
bindPhoneField('fpPhone', 'fpCc', fpDraft);
byId('fpVeloId').addEventListener('input', () => { const v = byId('fpVeloId'); const c = v.value.replace(/\D/g, '').slice(0, 5); if (c !== v.value) v.value = c; fpErr('D', ''); fpDraft(); });
byId('fpVeloId').addEventListener('keydown', (e) => { if (e.key === 'Enter') byId('fpPhone').focus(); });
byId('fpPhone').addEventListener('keydown', (e) => { if (e.key === 'Enter') fpNext(); });
byId('fpNext').addEventListener('click', fpNext);
byId('fpVerify').addEventListener('click', fpVerify);
byId('fpResendBtn').addEventListener('click', fpResend);
byId('fpEdit').addEventListener('click', fpEdit);
byId('fpConfirm').addEventListener('click', fpConfirm);
byId('fpClose').addEventListener('click', fpCloseUI);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fp.open) fpCloseUI(); });
fpBoxes().forEach((inp, i, all) => {
  inp.addEventListener('input', () => {
    const v = inp.value.replace(/\D/g, '');
    if (v.length > 1) { fpFill(v); return; }                                   // pasted, or autofilled from the text message
    inp.value = v; inp.classList.toggle('filled', !!v);
    byId('fpOtp').classList.remove('bad'); fpErr('O', '');
    if (v && i < 3) all[i + 1].focus();
    if (fpCode().length === 4) fpVerify();
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !inp.value && i > 0) { all[i - 1].value = ''; all[i - 1].classList.remove('filled'); all[i - 1].focus(); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' && i > 0) all[i - 1].focus();
    else if (e.key === 'ArrowRight' && i < 3) all[i + 1].focus();
    else if (e.key === 'Enter') fpVerify();
  });
  inp.addEventListener('focus', () => { try { inp.select(); } catch (e) { /* ignore */ } });
  inp.addEventListener('paste', (e) => {
    const t = ((e.clipboardData || window.clipboardData).getData('text') || '').replace(/\D/g, '');
    if (t.length > 1) { e.preventDefault(); fpFill(t); }
  });
});
byId('passwordGateForgot').addEventListener('click', () => fpOpen('reset'));
byId('forgotPasswordBtn').addEventListener('click', () => fpOpen('reset'));
byId('verifyPhoneBtn').addEventListener('click', () => fpOpen('verify'));

// =====================================================================
// CHAT BACKUP & RESTORE (WhatsApp-style)
//   • Back Up Now → one rolling file "Velo Backup.json" in the person's own Google Drive ("Velo Backups" folder, drive.file scope)
//   • Save A Copy To This Device → the same file as a download
//   • Restore (from Drive or a file) → shows what is inside, then puts back chats and messages that are missing. Nothing is overwritten.
// =====================================================================
const BK_FILE = 'Velo Backup.json';
const bk = { busy: false, cancel: false, files: [], token: '' };
const bkKey = (n) => 'velo:' + n + ':' + (state.me ? state.me.uid : '');
function bkMeta() {
  try { const m = JSON.parse(localStorage.getItem(bkKey('backupMeta')) || 'null'); if (m && m.at) return m; } catch (e) { /* ignore */ }
  const old = Number(localStorage.getItem('velo:lastBackupAt') || 0);
  return old ? { at: old } : null;
}
function bkSetMeta(m) { try { localStorage.setItem(bkKey('backupMeta'), JSON.stringify(m)); localStorage.setItem('velo:lastBackupAt', String(m.at)); } catch (e) { /* ignore */ } }
function bkSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
function bkWhen(ms) {
  const d = new Date(ms), now = new Date(), tm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return 'Today, ' + tm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday, ' + tm;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + tm;
}
const bkIncludeMedia = () => localStorage.getItem('velo:backupMedia') !== '0';
function refreshBackupStatus() {
  const sub = byId('driveBackupStatus'), title = byId('bkTitle'), stats = byId('bkStats');
  if (!sub) return;
  const m = bkMeta(), mode = localStorage.getItem('velo:backup') || 'daily';
  if (!m) {
    title.textContent = 'No backup yet'; sub.textContent = 'Back up your chats so you can bring them back any time.';
    stats.classList.add('hidden'); stats.innerHTML = ''; return;
  }
  title.textContent = 'Last backup · ' + bkWhen(m.at);
  const dueDays = mode === 'weekly' ? 7 : mode === 'monthly' ? 30 : mode === 'manual' ? Infinity : 1;
  sub.textContent = (Date.now() - m.at) / 86400000 >= dueDays ? 'A new backup is due.' : m.where === 'device' ? 'Saved on this phone.' : m.where === 'both' ? 'Saved on this phone and in your Google Drive.' : 'Safe in your Google Drive.';
  const chips = [];
  if (m.chats != null) chips.push(m.chats + (m.chats === 1 ? ' chat' : ' chats'));
  if (m.messages != null) chips.push(m.messages.toLocaleString() + (m.messages === 1 ? ' message' : ' messages'));
  if (m.bytes) chips.push(bkSize(m.bytes));
  stats.innerHTML = chips.map(c => '<span>' + escapeHTML(c) + '</span>').join('');
  stats.classList.toggle('hidden', !chips.length);
}
function bkProgress(pct, text) {
  const box = byId('bkProgress'); box.classList.remove('hidden');
  byId('bkBar').style.width = Math.max(2, Math.min(100, pct)) + '%'; byId('bkStep').textContent = text || '';
  byId('bkIc').classList.toggle('spin', pct < 100);
}
function bkProgressDone(delay) { setTimeout(() => { byId('bkProgress').classList.add('hidden'); byId('bkIc').classList.remove('spin'); }, delay || 1800); }

// ----- Firestore ⇄ JSON -----
function bkPack(v) {
  if (v == null) return v;
  if (typeof v.toMillis === 'function') return { __ts: v.toMillis() };
  if (Array.isArray(v)) return v.map(bkPack);
  if (typeof v === 'object') { const o = {}; for (const k in v) { const x = bkPack(v[k]); if (x !== undefined) o[k] = x; } return o; }
  if (typeof v === 'function') return undefined;
  return v;
}
function bkUnpack(v) {
  if (Array.isArray(v)) return v.map(bkUnpack);
  if (v && typeof v === 'object') {
    if (typeof v.__ts === 'number') return Timestamp.fromMillis(v.__ts);
    if (typeof v.seconds === 'number' && typeof v.nanoseconds === 'number') return new Timestamp(v.seconds, v.nanoseconds);   // older backups
    const o = {}; for (const k in v) o[k] = bkUnpack(v[k]); return o;
  }
  return v;
}
function bkStripMedia(m) {
  let dropped = false;
  for (const k of Object.keys(m)) { if (typeof m[k] === 'string' && m[k].length > 20000 && /^data:/.test(m[k])) { delete m[k]; dropped = true; } }
  if (dropped) m.mediaOmitted = true;
  return m;
}
const BK_KEEP = /^velo:(nicknames|theme|backup|backupMedia|enterSend|region|toggle\w+|wall:.+|wallImg:.+)$/;
const bkKeepKey = (k) => BK_KEEP.test(k) || k === 'velo:calls:' + state.me.uid || k === 'velo:channels:' + state.me.uid || k === 'velo:sched:' + state.me.uid;
function bkSettings() {
  const out = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !bkKeepKey(k)) continue;
    const v = localStorage.getItem(k); if (v != null && v.length < 300000) out[k] = v;
  }
  return out;
}
async function bkBuild(onProgress) {
  const media = bkIncludeMedia();
  const snap = await getDocs(query(collection(db, 'chats'), where('participants', 'array-contains', state.me.uid)));
  const out = []; let msgCount = 0;
  for (let i = 0; i < snap.docs.length; i++) {
    const cd = snap.docs[i], id = cd.id, c = cd.data();
    if (onProgress) onProgress(i, snap.docs.length);
    const ms = await getDocs(query(collection(db, 'chats', id, 'messages'), orderBy('ts', 'asc')));
    const fsMsgs = ms.docs.map(m => Object.assign({ id: m.id }, m.data()));
    const have = new Set(fsMsgs.map(m => m.id));
    const localImgs = ((chats[id] && chats[id].messages) || []).filter(m => m.kind === 'image' && !have.has(m.id));   // photos that only exist on this device
    const all = [...fsMsgs, ...localImgs].sort((a, b) => tsMillis(a.ts) - tsMillis(b.ts)).map(m => { const p = bkPack(m); return media ? p : bkStripMedia(p); });
    msgCount += all.length;
    out.push({ id, name: c.name || null, isGroup: !!c.isGroup, isNote: !!c.isNote, participants: c.participants || [], disappearMs: c.disappearMs || 0, createdAt: bkPack(c.createdAt) || null, messages: all });
  }
  if (onProgress) onProgress(snap.docs.length, snap.docs.length);
  const me = state.me;
  const backup = {
    format: 'velo-backup', version: 2, app: APP_KIND, exportedAt: new Date().toISOString(), includeMedia: media,
    account: { uid: me.uid, name: me.name, email: me.email, veloId: me.veloId, phone: me.phone || '' },
    stats: { chats: out.length, messages: msgCount },
    contactNames: Object.assign({}, contactNicknames), settings: bkSettings(), chats: out,
  };
  const json = JSON.stringify(backup);
  return { json, bytes: json.length, chats: out.length, messages: msgCount };
}

// ----- Google Drive -----
async function ensureDriveAccessToken() {
  if (driveAccessToken && Date.now() < driveTokenExpiresAt) return driveAccessToken;
  // Consent was already given at sign-up, so hinting the account means no chooser/consent screen — it just opens and closes.
  driveProvider.setCustomParameters({ login_hint: (auth.currentUser && auth.currentUser.email) || '' });
  const result = await veloReauth(auth.currentUser, driveProvider);
  const cred = veloCredFromResult(result);
  driveAccessToken = cred.accessToken;
  driveTokenExpiresAt = Date.now() + 50 * 60 * 1000;   // Google access tokens run ~1hr; refresh a bit early
  return driveAccessToken;
}
async function driveJson(token, url, opts) {
  const res = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + token }, (opts && opts.headers) || {}) }));
  if (res.status === 401) { driveAccessToken = null; const e = new Error('Google Drive access expired — tap again to continue.'); e.code = 'drive-expired'; throw e; }
  if (!res.ok) { const e = new Error('Google Drive said no (' + res.status + ').'); e.code = 'drive-' + res.status; throw e; }
  return res;
}
async function findDriveFolder(token, create) {
  const q = encodeURIComponent("name='Velo Backups' and mimeType='application/vnd.google-apps.folder' and trashed=false");
  const data = await (await driveJson(token, `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`)).json();
  if (data.files && data.files.length) return data.files[0].id;
  if (!create) return null;
  const made = await (await driveJson(token, 'https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Velo Backups', mimeType: 'application/vnd.google-apps.folder' }) })).json();
  return made.id;
}
async function driveUpsert(token, folderId, name, json) {
  const q = encodeURIComponent(`name='${name}' and '${folderId}' in parents and trashed=false`);
  const found = await (await driveJson(token, `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`)).json();
  if (found.files && found.files.length) {                                     // one rolling backup — replace its content
    return (await driveJson(token, `https://www.googleapis.com/upload/drive/v3/files/${found.files[0].id}?uploadType=media&fields=id,size`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: json })).json();
  }
  const boundary = 'velo-' + Date.now();
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folderId], mimeType: 'application/json' })}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${json}\r\n--${boundary}--`;
  return (await driveJson(token, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body })).json();
}
function bkFail(err) {
  if (err && (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request')) return 'Backup cancelled';
  if (err && err.code === 'auth/user-mismatch') return "Please pick the same Google account you're signed in with.";
  if (err && err.code === 'auth/popup-blocked') return 'Allow pop-ups for this site, then tap again.';
  if (err && err.code && /^auth\//.test(err.code)) return friendlyAuthError(err);
  if (err && /^drive-/.test(err.code || '')) return err.message;
  return 'That did not work — check your connection and try again.';
}
async function backupToGoogleDrive() {
  if (!state.me || bk.busy) return;
  bk.busy = true;
  const btn = byId('driveBackupBtn'); setBtnLoading(btn, true);
  bkProgress(3, 'Connecting to Google Drive…');
  try {
    const token = await ensureDriveAccessToken();
    bkProgress(8, 'Checking your Drive folder…');
    const folderId = await findDriveFolder(token, true);
    const b = await bkBuild((i, n) => bkProgress(10 + Math.round(i / Math.max(1, n) * 68), n ? 'Reading chats… ' + i + ' of ' + n : 'Reading chats…'));
    bkProgress(84, 'Uploading ' + bkSize(b.bytes) + ' to Google Drive…');
    await driveUpsert(token, folderId, BK_FILE, b.json);
    bkSetMeta({ at: Date.now(), bytes: b.bytes, chats: b.chats, messages: b.messages, where: 'drive' });
    bkProgress(100, 'Backup complete');
    refreshBackupStatus();
    toast('Backed up ' + b.chats + (b.chats === 1 ? ' chat' : ' chats') + ' · ' + b.messages.toLocaleString() + ' messages');
  } catch (err) {
    console.error('backup', err);
    bkProgress(100, 'Backup did not finish'); toast(bkFail(err));
  } finally { setBtnLoading(btn, false); bk.busy = false; bkProgressDone(); }
}
async function backupToDevice() {
  if (!state.me || bk.busy) return;
  bk.busy = true; const btn = byId('backupFileBtn'); setBtnLoading(btn, true); bkProgress(5, 'Reading chats…');
  try {
    const b = await bkBuild((i, n) => bkProgress(5 + Math.round(i / Math.max(1, n) * 85), n ? 'Reading chats… ' + i + ' of ' + n : 'Reading chats…'));
    const blob = new Blob([b.json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'Velo Backup ' + (state.me.veloId || '') + ' ' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    bkSetMeta({ at: Date.now(), bytes: b.bytes, chats: b.chats, messages: b.messages, where: 'device' });
    bkProgress(100, 'Saved'); refreshBackupStatus(); toast('Backup saved to this device');
  } catch (err) { console.error(err); toast('Could not create the backup — try again.'); }
  finally { setBtnLoading(btn, false); bk.busy = false; bkProgressDone(); }
}
function bkDue() {
  const mode = localStorage.getItem('velo:backup') || 'daily'; if (mode === 'manual') return false;
  const m = bkMeta(); if (!m) return false;                                    // the first backup is always the person's own choice
  return Date.now() - m.at >= (mode === 'weekly' ? 7 : mode === 'monthly' ? 30 : 1) * 86400000;
}
function bkMaybeAuto() {
  if (!state.me || bk.busy || !vbDest() || !bkDue()) return;
  if (Date.now() - Number(localStorage.getItem(bkKey('backupAsked')) || 0) < 12 * 3600e3) return;
  if (byId('passwordGateModal').classList.contains('show') || byId('confirmModal').classList.contains('show') || fp.open) return;
  localStorage.setItem(bkKey('backupAsked'), String(Date.now()));
  if (vbAutoDirect()) { veloBackupNow(true); return; }
  const mode = localStorage.getItem('velo:backup') || 'daily';
  confirmAction('Back up your chats?', 'Your ' + mode + ' backup is due. It only takes a moment and is saved ' + vbWhereText() + '.', () => veloBackupNow(true), 'Back Up', true);
}

// =====================================================================
// VELO 4.0 — BACK UP TO THE PHONE
//   This block is pasted into app.js by shared/prepare-web.mjs (just before the "restore" section),
//   so it can use the app's own chat / Drive / progress helpers.
//
//   Settings > Privacy > "Back Up To" picks the destination:
//        'both'   = this phone + Google Drive
//        'drive'  = Google Drive only          (the way it always worked)
//        'device' = this phone only
//   On the phone the chats are written (by the Android side: VeloBackup.java) to
//        <Velo Business | Velo Messenger> / BackUPs / Chats / <chat name> / Messages  (messages.json + ReadMessagesHere.md)
//                                                                         / Medias    (photos, voice messages)
//   While it runs a progress pop-up (with an X) is shown, and the phone shows a progress notification.
// =====================================================================
const VB = { pct: 0, service: false, waitingPerm: false, resume: false };
const vbNative = () => (window.VeloAndroid && typeof window.VeloAndroid.backupBegin === 'function') ? window.VeloAndroid : null;
const vbAppName = () => APP_KIND === 'business' ? 'Velo Business' : 'Velo Messenger';
const vbWantsDevice = (d) => d === 'both' || d === 'device';
const vbWantsDrive = (d) => d === 'both' || d === 'drive';
function vbDest() { const v = localStorage.getItem('velo:backupDest'); return v === null ? 'drive' : v; }
function vbSetDest(v) { try { localStorage.setItem('velo:backupDest', v); } catch (e) { /* ignore */ } }
function vbWhereText(d) {
  d = d === undefined ? vbDest() : d;
  const folder = vbAppName() + ' › BackUPs › Chats';
  if (d === 'both') return 'on this phone (' + folder + ') and in your Google Drive';
  if (d === 'device') return 'on this phone (' + folder + ')';
  if (d === 'drive') return 'in your own Google Drive';
  return 'nowhere yet — choose where to back up';
}
function vbAccessOk() {
  const n = vbNative(); if (!n) return false;
  try { return n.storageState() === 'ok' || localStorage.getItem('velo:backupDocs') === '1'; } catch (e) { return false; }
}
const vbMs = (ts) => {
  if (ts == null) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts === 'number') return ts;
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  return 0;
};
const vbYield = () => new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
const vbSafe = (s) => String(s || 'Chat').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 60).trim() || 'Chat';
const vbDay = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const vbClock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const vbStamp = (ms) => {
  const d = new Date(ms || Date.now()), p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
};
const VB_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/avif': 'avif',
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'video/mp4': 'mp4', 'video/webm': 'webm' };

// ----- names -----
function vbChatName(id, c) {
  try { const live = chats[id]; if (live) { const n = chatDisplayName(live); if (n && n !== 'Unknown user') return n; } } catch (e) { /* ignore */ }
  if (c.isNote) return 'My Note';
  if (c.isGroup) return c.name || 'Group';
  const other = (c.participants || []).find((p) => p !== state.me.uid);
  return (other && (contactNicknames[other] || (contacts[other] && contacts[other].name))) || ('Chat ' + String(id).slice(0, 6));
}
function vbSender(uid, chatName, isGroup) {
  if (uid && uid === state.me.uid) return 'You';
  const n = uid && (contactNicknames[uid] || (contacts[uid] && contacts[uid].name));
  return n || (!isGroup && chatName) || 'Someone';
}
function vbFolderName(name, id, used) {
  let f = vbSafe(name);
  if (used.has(f.toLowerCase())) f = vbSafe(name + ' (' + String(id).slice(0, 4) + ')');
  used.add(f.toLowerCase());
  return f;
}

// ----- writing to the phone -----
function vbWriteError(r) { const e = new Error(String(r).replace(/^error:\s*/, '')); e.code = 'vb-write'; return e; }
function vbWriteText(rel, text) {
  const n = vbNative(); let p = 0, first = true; const CH = 900000;
  while (p < text.length || first) {
    let end = Math.min(text.length, p + CH);
    if (end < text.length) { const c = text.charCodeAt(end - 1); if (c >= 0xD800 && c <= 0xDBFF) end -= 1; }   // never split an emoji in two
    const r = n.backupWrite(rel, text.slice(p, end), !first);
    if (r !== 'ok') throw vbWriteError(r);
    p = end; first = false;
  }
}
function vbWriteB64(rel, b64) {
  const n = vbNative(); const CH = 786432;                      // a multiple of 4, so every piece decodes on its own
  for (let p = 0, first = true; p < b64.length || first; p += CH, first = false) {
    const r = n.backupWriteB64(rel, b64.slice(p, p + CH), !first);
    if (r !== 'ok') throw vbWriteError(r);
  }
}
function vbParseData(u) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),/.exec(u);
  if (!m) return null;
  const rest = u.slice(m[0].length);
  if (/;base64/i.test(m[2])) return { mime: (m[1] || '').toLowerCase(), b64: rest };
  try { return { mime: (m[1] || '').toLowerCase(), b64: btoa(decodeURIComponent(rest)) }; } catch (e) { return null; }
}
function vbCheckCancel() {
  const n = vbNative();
  let c = bk.cancel;
  if (!c && n) { try { c = !!n.backupCancelled(); } catch (e) { /* ignore */ } }
  if (c) { const e = new Error('cancelled'); e.code = 'vb-cancel'; throw e; }
}

// ----- ReadMessagesHere.md -----
function vbBody(r) {
  const file = (f) => '[' + f.split('/').pop() + '](../' + encodeURI(f) + ')';
  if (r.system) return 'ℹ️ ' + (r.text || '');
  if (r.kind === 'image') return '📷 Photo' + (r.mediaFile ? ' — ' + file(r.mediaFile) : r.mediaOmitted ? ' (photos were left out of this backup)' : '') + (r.text ? '\n' + r.text : '');
  if (r.kind === 'voice') {
    const d = Number(r.duration) || 0;
    return '🎤 Voice message' + (d ? ' (' + Math.floor(d / 60) + ':' + String(Math.round(d % 60)).padStart(2, '0') + ')' : '') + (r.mediaFile ? ' — ' + file(r.mediaFile) : r.mediaOmitted ? ' (voice messages were left out of this backup)' : '');
  }
  if (r.kind === 'poll') return '📊 Poll: ' + (r.question || '') + (Array.isArray(r.options) ? '\n' + r.options.map((o) => '• ' + (o && o.text != null ? o.text : o)).join('\n') : '');
  if (r.kind === 'order') return '🛒 Order ' + (r.orderId || '') + (r.total != null ? ' — total ' + r.total + (r.cur ? ' ' + r.cur : '') : '') + (r.text ? '\n' + r.text : '');
  let t = r.text || '';
  if (r.link && r.link.url) t += (t ? '\n' : '') + '🔗 ' + r.link.url;
  return t;
}
function vbMarkdown(name, isGroup, rows, counts) {
  const L = [];
  const now = Date.now();
  L.push('# ' + (isGroup ? 'Group: ' : 'Chat with ') + name, '');
  L.push('Backed up from **' + vbAppName() + '** on ' + vbDay(now) + ', ' + vbClock(now) + '  ');
  L.push(rows.length.toLocaleString() + (rows.length === 1 ? ' message' : ' messages') + (counts.photos ? ' · ' + counts.photos + (counts.photos === 1 ? ' photo' : ' photos') : '') + (counts.voices ? ' · ' + counts.voices + (counts.voices === 1 ? ' voice message' : ' voice messages') : '') + '  ');
  L.push('Photos and voice messages are in the **Medias** folder, next to the Messages folder.', '');
  let day = null;
  for (const r of rows) {
    const d = r.ts ? vbDay(r.ts) : 'Date unknown';
    if (d !== day) { day = d; L.push('', '## ' + d, ''); }
    const lines = String(vbBody(r)).split('\n');
    const who = r.system ? '' : '**' + r.fromName + ':** ';
    const lead = (r.forwarded ? '↪ Forwarded · ' : '');
    let first = '[' + (r.ts ? vbClock(r.ts) : '--:--') + '] ' + who + lead + lines[0];
    if (r.edited) lines[lines.length - 1] += ' (edited)';
    if (lines.length === 1 && r.edited) first += ' (edited)';
    const out = [first];
    for (let i = 1; i < lines.length; i++) out.push('    ' + lines[i]);      // indented, so text can never turn into headings or lists
    if (r.replyTo && (r.replyTo.text || r.replyTo.sender)) out.push('    ↩ Replying to ' + (r.replyTo.sender || 'a message') + ': “' + String(r.replyTo.text || '').slice(0, 90) + '”');
    L.push(out.join('  \n'), '');
  }
  return L.join('\n');
}

// ----- one chat -> its folder on the phone -----
async function vbWriteChat(o) {
  const { id, c, name, all, folder, media, base, span, i, total } = o;
  const isGroup = !!c.isGroup;
  const dir = 'Chats/' + folder + '/';
  const used = new Set();
  const rows = [], counts = { photos: 0, voices: 0 };
  const head = 'Chat ' + (i + 1) + ' of ' + total + ' · ' + name;
  for (let k = 0; k < all.length; k++) {
    const m = all[k], ms = vbMs(m.ts);
    const row = bkPack(m);
    row.ts = ms; row.at = ms ? new Date(ms).toISOString() : null; row.fromName = m.system ? '' : vbSender(m.from, name, isGroup);
    for (const key of Object.keys(row)) {
      const v = row[key];
      if (typeof v !== 'string' || v.length < 2000 || !/^data:/.test(v)) continue;
      delete row[key];
      if (!media) { row.mediaOmitted = true; continue; }
      const parsed = vbParseData(v);
      if (!parsed) { row.mediaOmitted = true; continue; }
      const isVoice = m.kind === 'voice' || /^audio\//.test(parsed.mime);
      const ext = VB_EXT[parsed.mime] || (parsed.mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
      let fname = vbStamp(ms) + '_' + (isVoice ? 'voice' : 'photo') + '_' + String(m.id || k).replace(/[^A-Za-z0-9]/g, '').slice(-6);
      let n = 1; const stem = fname; while (used.has(fname)) fname = stem + '-' + (++n);
      used.add(fname);
      vbWriteB64(dir + 'Medias/' + fname + '.' + ext, parsed.b64);
      row.mediaFile = 'Medias/' + fname + '.' + ext;
      if (isVoice) counts.voices++; else counts.photos++;
      vbProgress(base + span * 0.9 * ((k + 1) / all.length), head, (isVoice ? 'Saving voice messages… ' : 'Saving photos… ') + (counts.photos + counts.voices));
      await vbYield(); vbCheckCancel();
    }
    rows.push(row);
    if (k % 60 === 59) { vbProgress(base + span * 0.9 * ((k + 1) / all.length), head, 'Saving messages… ' + (k + 1) + ' of ' + all.length); await vbYield(); vbCheckCancel(); }
  }
  vbProgress(base + span * 0.92, head, 'Writing ReadMessagesHere.md…');
  const me = state.me;
  const data = {
    format: 'velo-chat-backup', version: 1, app: APP_KIND, exportedAt: new Date().toISOString(),
    account: { uid: me.uid, name: me.name || '', veloId: me.veloId || '' },
    chat: { id, name, isGroup, isNote: !!c.isNote, participants: c.participants || [], disappearMs: c.disappearMs || 0 },
    messages: rows,
  };
  vbWriteText(dir + 'Messages/messages.json', JSON.stringify(data));
  vbWriteText(dir + 'Messages/ReadMessagesHere.md', vbMarkdown(name, isGroup, rows, counts));
  return counts;
}

// ----- the progress pop-up + notification -----
function vbProgress(pct, detail, sub) {
  pct = Math.max(0, Math.min(100, Math.round(pct)));
  VB.pct = pct;
  byId('bkRunPct').textContent = pct + '%';
  byId('bkRunBar').style.width = Math.max(2, pct) + '%';
  if (detail != null) byId('bkRunDetail').textContent = detail;
  if (sub != null) byId('bkRunSub').textContent = sub;
  bkProgress(pct, [detail, sub].filter(Boolean).join(' · '));
  const n = vbNative();
  if (n && VB.service) { try { n.backupProgress(pct, [detail, sub].filter(Boolean).join(' · ')); } catch (e) { /* ignore */ } }
}
function vbOpenRun(dest, folder, quiet) {
  if (dest) {
    const card = byId('bkRunCard');
    card.classList.add('running'); card.classList.remove('failed');
    byId('bkRunTitle').textContent = vbWantsDevice(dest) ? 'Backing up your chats' : 'Backing up to Google Drive';
    byId('bkRunPct').textContent = '0%'; byId('bkRunBar').style.width = '2%';
    byId('bkRunDetail').textContent = 'Getting ready…'; byId('bkRunSub').textContent = '';
    const pathEl = byId('bkRunPath');
    if (folder && folder.path) { pathEl.textContent = 'Saving to: ' + folder.path + (folder.where === 'documents' ? '  (Documents folder)' : ''); pathEl.classList.remove('hidden'); }
    else { pathEl.textContent = ''; pathEl.classList.add('hidden'); }
    byId('bkRunNote').classList.remove('hidden');
    const cb = byId('bkRunCancel'); cb.classList.remove('hidden'); cb.disabled = false; cb.textContent = 'Cancel backup';
    byId('bkRunHide').textContent = 'Run in background';
  }
  if (!quiet) showModal('bkRunModal');
}
function vbFinish(st, text) {
  const ok = st === 'done';
  const title = ok ? 'Backup complete' : st === 'cancelled' ? 'Backup cancelled' : 'Backup did not finish';
  const card = byId('bkRunCard');
  card.classList.remove('running'); card.classList.toggle('failed', !ok);
  byId('bkRunTitle').textContent = title;
  byId('bkRunPct').textContent = (ok ? 100 : VB.pct) + '%';
  if (ok) byId('bkRunBar').style.width = '100%';
  byId('bkRunDetail').textContent = text; byId('bkRunSub').textContent = '';
  byId('bkRunNote').classList.add('hidden'); byId('bkRunCancel').classList.add('hidden');
  byId('bkRunHide').textContent = 'Done';
  const n = vbNative();
  if (n && VB.service) { try { n.backupEnd(ok, text); } catch (e) { /* ignore */ } }
  VB.service = false;
  bk.busy = false; bk.cancel = false;
  setBtnLoading(byId('driveBackupBtn'), false);
  bkProgress(100, title);
  bkProgressDone();
  refreshBackupStatus();
  if (!byId('bkRunModal').classList.contains('show')) toast(ok ? 'Backup complete' : title);
}
byId('restoreModal').insertAdjacentHTML('afterend',
  '<div class="modal-wrap" id="bkRunModal"><div class="modal-card vb-run running" id="bkRunCard">' +
    '<div class="vb-ic"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4 4 0 0 1-.5 7.97"/><path d="M12 12v8M9 15l3-3 3 3"/></svg></div>' +
    '<h3 id="bkRunTitle">Backing up your chats</h3>' +
    '<div class="vb-pct" id="bkRunPct">0%</div>' +
    '<div class="vb-bar"><i id="bkRunBar"></i></div>' +
    '<div class="vb-detail" id="bkRunDetail">Getting ready…</div>' +
    '<div class="vb-sub" id="bkRunSub"></div>' +
    '<div class="vb-path hidden" id="bkRunPath"></div>' +
    '<p class="vb-note" id="bkRunNote">You can close this. The backup keeps running in the background and its progress shows in your notifications.</p>' +
    '<div class="btn-row"><button class="btn btn-outline vb-cancel" id="bkRunCancel" type="button">Cancel backup</button><button class="btn btn-primary" id="bkRunHide" type="button" data-dismiss>Run in background</button></div>' +
  '</div></div>' +
  '<div class="modal-wrap" id="bkPermModal"><div class="modal-card vb-perm">' +
    '<h3>Allow Velo to save backups</h3>' +
    '<p>To make the “<b id="bkPermName"></b>” folder on your phone, Android needs you to switch on <b>Allow access to manage all files</b> for Velo.</p>' +
    '<ol class="vb-steps"><li>Tap <b>Allow</b></li><li>Switch on <b>Allow access to manage all files</b></li><li>Come back to Velo</li></ol>' +
    '<div class="vb-stack"><button class="btn btn-primary" id="bkPermAllow" type="button">Allow</button>' +
    '<button class="btn btn-outline" id="bkPermDocs" type="button">Save in my Documents folder instead</button>' +
    '<button class="btn btn-ghost" id="bkPermLater" type="button">Not now</button></div>' +
  '</div></div>');
byId('bkPermName').textContent = vbAppName();
byId('bkRunCancel').addEventListener('click', () => { bk.cancel = true; const b = byId('bkRunCancel'); b.disabled = true; b.textContent = 'Cancelling…'; });
byId('bkRunHide').addEventListener('click', () => hideModal('bkRunModal'));
byId('bkCard').addEventListener('click', () => { if (bk.busy) showModal('bkRunModal'); });

// ----- permission -----
function vbEnsureAccess(resume) {
  if (vbAccessOk()) return true;
  VB.resume = !!resume;
  showModal('bkPermModal');
  return false;
}
byId('bkPermAllow').addEventListener('click', () => {
  hideModal('bkPermModal');
  const n = vbNative(); if (!n) return;
  VB.waitingPerm = true;
  try { n.requestStorage(); } catch (e) { VB.waitingPerm = false; }
});
byId('bkPermDocs').addEventListener('click', () => {
  hideModal('bkPermModal');
  try { localStorage.setItem('velo:backupDocs', '1'); } catch (e) { /* ignore */ }
  vbSyncToggles();
  toast('Backups will be saved in your Documents folder');
  if (VB.resume) { VB.resume = false; veloBackupNow(false); }
});
function vbPermBack() {
  if (!VB.waitingPerm) return;
  const n = vbNative(); if (!n) return;
  let ok = false;
  try { ok = n.storageState() === 'ok'; } catch (e) { /* ignore */ }
  VB.waitingPerm = false;
  vbSyncToggles();
  if (ok) {
    try { localStorage.removeItem('velo:backupDocs'); } catch (e) { /* ignore */ }
    toast('Allowed — backups will go in the “' + vbAppName() + '” folder');
    if (VB.resume) { VB.resume = false; veloBackupNow(false); }
  } else toast('Access was not switched on');
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') vbPermBack(); });
window.addEventListener('focus', vbPermBack);

// ----- Settings: "Back Up To" switches -----
function vbSyncToggles() {
  const d = vbDest();
  [['toggleDestBoth', 'both'], ['toggleDestDrive', 'drive'], ['toggleDestDevice', 'device']].forEach(([id, v]) => {
    const el = byId(id); el.checked = d === v;
    const row = el.closest('.toggle-row'); if (row) row.classList.toggle('on', d === v);
  });
  const note = byId('vbNote');
  if (!note) return;
  let t = d ? 'Saved ' + vbWhereText(d) + '.' : 'Turn one on to choose where your backups are saved.';
  if (vbWantsDevice(d)) {
    if (!vbNative()) t += ' (Saving to the phone works in the Velo app.)';
    else if (!vbAccessOk()) t += ' Velo will ask for permission the first time.';
    else if (localStorage.getItem('velo:backupDocs') === '1') t += ' (In the Documents folder.)';
  }
  note.textContent = t;
}
[['toggleDestBoth', 'both'], ['toggleDestDrive', 'drive'], ['toggleDestDevice', 'device']].forEach(([id, v]) => {
  byId(id).addEventListener('change', (e) => {
    if (!e.target.checked) { vbSetDest(''); vbSyncToggles(); return; }
    vbSetDest(v); vbSyncToggles();
    if (vbWantsDevice(v)) { if (!vbNative()) toast('Saving to your phone works in the Velo app.'); else vbEnsureAccess(false); }
  });
});

// ----- run a backup -----
async function veloBackupNow(auto) {
  if (!state.me) return;
  if (bk.busy) { showModal('bkRunModal'); return; }
  const dest = vbDest();
  if (!dest) { toast('Turn on one of the “Back Up To” options first'); return; }
  const device = vbWantsDevice(dest), drive = vbWantsDrive(dest), nat = vbNative();
  if (device && !nat) { toast('Saving to your phone works in the Velo app.'); return; }
  let folder = null;
  if (device) {
    if (!vbAccessOk()) { vbEnsureAccess(true); return; }
    try { folder = JSON.parse(nat.backupBegin(localStorage.getItem('velo:backupDocs') === '1')); } catch (e) { folder = { ok: false, error: 'The phone did not answer' }; }
    if (!folder.ok) {
      if (folder.error === 'need-all-files' || folder.error === 'need-permission') { vbEnsureAccess(true); return; }
      toast('Could not make the backup folder: ' + folder.error); return;
    }
  }
  bk.busy = true; bk.cancel = false; VB.pct = 0;
  setBtnLoading(byId('driveBackupBtn'), true);
  VB.service = false;
  if (nat) { try { nat.backupServiceStart(device ? 'Backing up your chats' : 'Backing up to Google Drive'); VB.service = true; } catch (e) { /* ignore */ } }
  vbOpenRun(dest, folder, !!auto);
  try {
    let token = null, folderId = null;
    if (drive) {
      vbProgress(2, 'Connecting to Google Drive…', '');
      token = await ensureDriveAccessToken();
      vbProgress(4, 'Checking your Drive folder…', '');
      folderId = await findDriveFolder(token, true);
    }
    vbCheckCancel();
    const media = bkIncludeMedia();
    vbProgress(5, 'Finding your chats…', '');
    const snap = await getDocs(query(collection(db, 'chats'), where('participants', 'array-contains', state.me.uid)));
    const docs = snap.docs, total = docs.length;
    const readTo = drive ? (device ? 80 : 76) : 98;
    const span = (readTo - 5) / Math.max(1, total);
    const out = [], names = new Set();
    let msgCount = 0, photos = 0, voices = 0;
    for (let i = 0; i < total; i++) {
      vbCheckCancel();
      const cd = docs[i], id = cd.id, c = cd.data();
      const name = vbChatName(id, c), base = 5 + span * i;
      vbProgress(base, 'Chat ' + (i + 1) + ' of ' + total + ' · ' + name, 'Reading messages…');
      const ms = await getDocs(query(collection(db, 'chats', id, 'messages'), orderBy('ts', 'asc')));
      const fsMsgs = ms.docs.map((m) => Object.assign({ id: m.id }, m.data()));
      const have = new Set(fsMsgs.map((m) => m.id));
      const localImgs = ((chats[id] && chats[id].messages) || []).filter((m) => m.kind === 'image' && !have.has(m.id));   // photos that only exist on this phone
      const all = [...fsMsgs, ...localImgs].sort((a, b) => vbMs(a.ts) - vbMs(b.ts));
      msgCount += all.length;
      if (device) {
        const r = await vbWriteChat({ id, c, name, all, folder: vbFolderName(name, id, names), media, base, span, i, total });
        photos += r.photos; voices += r.voices;
      }
      if (drive) {
        out.push({ id, name: c.name || null, isGroup: !!c.isGroup, isNote: !!c.isNote, participants: c.participants || [], disappearMs: c.disappearMs || 0, createdAt: bkPack(c.createdAt) || null,
          messages: all.map((m) => { const p = bkPack(m); return media ? p : bkStripMedia(p); }) });
      }
      await vbYield();
    }
    let bytes = 0;
    if (drive) {
      vbCheckCancel();
      vbProgress(readTo, 'Preparing your Google Drive backup…', '');
      const me = state.me;
      const json = JSON.stringify({
        format: 'velo-backup', version: 2, app: APP_KIND, exportedAt: new Date().toISOString(), includeMedia: media,
        account: { uid: me.uid, name: me.name, email: me.email, veloId: me.veloId, phone: me.phone || '' },
        stats: { chats: out.length, messages: msgCount },
        contactNames: Object.assign({}, contactNicknames), settings: bkSettings(), chats: out,
      });
      bytes = json.length;
      vbProgress(readTo + 8, 'Uploading ' + bkSize(bytes) + ' to Google Drive…', '');
      await driveUpsert(token, folderId, BK_FILE, json);
    }
    bkSetMeta({ at: Date.now(), bytes, chats: total, messages: msgCount, where: dest, path: folder ? folder.path : '' });
    const parts = [total + (total === 1 ? ' chat' : ' chats'), msgCount.toLocaleString() + (msgCount === 1 ? ' message' : ' messages')];
    if (photos) parts.push(photos + (photos === 1 ? ' photo' : ' photos'));
    if (voices) parts.push(voices + (voices === 1 ? ' voice message' : ' voice messages'));
    vbFinish('done', parts.join(' · '));
  } catch (err) {
    if (err && err.code === 'vb-cancel') vbFinish('cancelled', device ? 'Stopped. What was already saved stays on your phone.' : 'Stopped. Nothing was uploaded.');
    else if (err && err.code === 'vb-write') { console.error('backup', err); vbFinish('failed', 'Could not save to your phone: ' + err.message); }
    else { console.error('backup', err); vbFinish('failed', bkFail(err)); }
  }
}
// "Back up now" when the backup is due: no question needed if nothing has to be signed in to
function vbAutoDirect() {
  const d = vbDest();
  if (!d) return false;
  if (d === 'device') return vbAccessOk();
  return !!(driveAccessToken && Date.now() < driveTokenExpiresAt) && (d === 'drive' || vbAccessOk());
}
window.veloBackupNow = veloBackupNow;
vbSyncToggles();

// ----- restore -----
let bkPending = null;
function rsSet(title, bodyHTML, { go, cancel = 'Cancel', goDisabled = false, hideGo = false, hideCancel = false } = {}) {
  byId('restoreTitle').textContent = title; byId('restoreBody').innerHTML = bodyHTML;
  const g = byId('restoreGo'), c = byId('restoreCancel');
  g.textContent = go || 'Restore'; g.disabled = goDisabled; g.classList.toggle('hidden', hideGo);
  c.textContent = cancel; c.classList.toggle('hidden', hideCancel); c.disabled = false;
  showModal('restoreModal');
}
function bkValidate(b) {
  if (!b || !Array.isArray(b.chats)) return "That file isn't a Velo backup.";
  if (b.account && b.account.uid && b.account.uid !== state.me.uid) return 'This backup belongs to a different Velo account' + (b.account.veloId ? ' (Velo ID ' + b.account.veloId + ')' : '') + '.';
  return '';
}
function bkPreview(b, sourceLabel) {
  const bad = bkValidate(b);
  if (bad) { rsSet("Can't restore this", '<p class="rs-warn" style="margin:6px 0 0">' + escapeHTML(bad) + '</p>', { hideGo: true, cancel: 'Close' }); return; }
  const nChats = b.chats.length, nMsgs = b.chats.reduce((a, c) => a + ((c.messages || []).length), 0);
  const when = b.exportedAt ? bkWhen(new Date(b.exportedAt).getTime()) : 'an earlier date';
  bkPending = b;
  rsSet('Restore your chats?',
    '<p class="rs-warn" style="margin:2px 0 0">Backup from <b>' + escapeHTML(when) + '</b> · ' + escapeHTML(sourceLabel) + '</p>' +
    '<div class="rs-sum"><div><b>' + nChats.toLocaleString() + '</b><span>chats</span></div><div><b>' + nMsgs.toLocaleString() + '</b><span>messages</span></div></div>' +
    '<p class="rs-warn">Chats that were deleted come back, and missing messages are put back in place. Nothing you have now is replaced. A restored chat also reappears for the other person in it.' + (b.includeMedia === false ? ' This backup was made without photos and voice messages.' : '') + '</p>',
    { go: 'Restore Now', goDisabled: !nChats });
}
async function bkReadFile(file) {
  if (!file) return;
  try { const text = await file.text(); bkPreview(JSON.parse(text), file.name); }
  catch (e) { rsSet("Can't restore this", '<p class="rs-warn" style="margin:6px 0 0">That file could not be read as a Velo backup.</p>', { hideGo: true, cancel: 'Close' }); }
}
async function restoreFromGoogleDrive() {
  if (!state.me || bk.busy) return;
  const btn = byId('restoreDriveBtn'); setBtnLoading(btn, true);
  try {
    const token = await ensureDriveAccessToken();
    const folderId = await findDriveFolder(token, false);
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and mimeType='application/json'`);
    const list = folderId ? (await (await driveJson(token, `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime desc&pageSize=10&fields=files(id,name,modifiedTime,size)`)).json()).files || [] : [];
    if (!list.length) { toast('No Velo backup found in your Google Drive yet.'); return; }
    bk.files = list; bk.token = token;
    rsSet('Choose a backup', '<div class="rs-list">' + list.map((f, i) => '<button class="rs-item" type="button" data-i="' + i + '" style="animation-delay:' + (i * 50) + 'ms"><span class="bk-ic" style="width:38px;height:38px;border-radius:12px"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4 4 0 0 1-.5 7.97"/></svg></span><span><div class="t1">' + escapeHTML(f.name) + '</div><div class="t2">' + escapeHTML(bkWhen(new Date(f.modifiedTime).getTime())) + (f.size ? ' · ' + bkSize(Number(f.size)) : '') + '</div></span></button>').join('') + '</div>', { hideGo: true });
    $$('#restoreBody .rs-item').forEach(el => el.addEventListener('click', async () => {
      const f = bk.files[Number(el.dataset.i)]; if (!f) return;
      rsSet('Reading backup…', '<div class="rs-bar"><i style="width:60%"></i></div><div class="rs-count">Downloading from Google Drive…</div>', { hideGo: true, hideCancel: true });
      try { const res = await driveJson(bk.token, `https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`); bkPreview(await res.json(), 'Google Drive'); }
      catch (e) { hideModal('restoreModal'); toast(bkFail(e)); }
    }));
  } catch (err) { console.error('restore', err); toast(bkFail(err)); }
  finally { setBtnLoading(btn, false); }
}
// the message as it will be written back (own messages exactly as they were; other people's carry the "imported" mark the rules already allow)
function bkMsgPayload(m, me, level, names) {
  const f = bkUnpack(m); delete f.id;
  if (typeof f.ts === 'number') f.ts = Timestamp.fromMillis(f.ts);
  if (!f.ts) f.ts = Timestamp.now();
  if (f.from && f.from !== me) {
    if (level === 0) { f.imported = true; f.importedBy = me; f.importedName = names[f.from] || ''; f.status = f.status || 'read'; }
    else return { from: f.from, text: previewText(f) || '', ts: f.ts, status: 'read', imported: true, importedBy: me, importedName: names[f.from] || '' };
  }
  return f;
}
async function bkCommit(chatId, items, me, level, names) {
  let batch = writeBatch(db), n = 0, bytes = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = writeBatch(db); n = 0; bytes = 0; } };
  for (const m of items) {
    const payload = bkMsgPayload(m, me, level, names), size = JSON.stringify(payload).length;
    if (n >= 200 || (bytes + size > 6e6 && n)) await flush();
    batch.set(doc(db, 'chats', chatId, 'messages', m.id), payload); n++; bytes += size;
  }
  await flush();
}
async function bkRestore(b) {
  const me = state.me.uid, list = b.chats.filter(c => c && c.id && Array.isArray(c.participants) && c.participants.includes(me));
  const names = {}; Object.values(contacts).forEach(c => { names[c.id] = c.name || ''; });
  bk.busy = true; bk.cancel = false;
  rsSet('Restoring…', '<div class="rs-bar"><i id="rsBar"></i></div><div class="rs-count" id="rsCount">Getting ready…</div>', { hideGo: true, cancel: 'Stop' });
  let chatsBack = 0, msgsBack = 0, failed = 0, rulesBlocked = false;
  for (let i = 0; i < list.length && !bk.cancel; i++) {
    const c = list[i];
    byId('rsBar').style.width = Math.round(i / list.length * 100) + '%'; byId('rsCount').textContent = 'Chat ' + (i + 1) + ' of ' + list.length;
    try {
      const cref = doc(db, 'chats', c.id);
      let cur = null; try { const s = await getDoc(cref); cur = s.exists() ? s.data() : null; } catch (e) { cur = undefined; }
      let created = false;
      if (cur === null) {
        const base = { participants: c.participants, isGroup: !!c.isGroup, createdAt: serverTimestamp(), lastMessage: null };
        if (c.isGroup) base.name = c.name || 'Group';
        if (c.isNote) base.isNote = true;
        await setDoc(cref, base); created = true; chatsBack++;
      }
      const have = new Set((await getDocs(collection(db, 'chats', c.id, 'messages'))).docs.map(d => d.id));
      const missing = (c.messages || []).filter(m => m && m.id && !have.has(m.id));
      const mine = missing.filter(m => !m.from || m.from === me), theirs = missing.filter(m => m.from && m.from !== me);
      if (mine.length) { try { await bkCommit(c.id, mine, me, 0, names); msgsBack += mine.length; } catch (e) { failed += mine.length; if (e && e.code === 'permission-denied') rulesBlocked = true; } }
      if (theirs.length) {
        try { await bkCommit(c.id, theirs, me, 0, names); msgsBack += theirs.length; }
        catch (e) {
          try { await bkCommit(c.id, theirs, me, 1, names); msgsBack += theirs.length; }
          catch (e2) { failed += theirs.length; if (e2 && e2.code === 'permission-denied') rulesBlocked = true; }
        }
      }
      const last = (c.messages || []).filter(m => m && !m.system).pop();
      if (last && (created || missing.length)) {
        const lts = bkUnpack(last).ts, lms = lts && lts.toMillis ? lts.toMillis() : 0;
        const curMs = cur && cur.lastMessage && cur.lastMessage.ts && cur.lastMessage.ts.toMillis ? cur.lastMessage.ts.toMillis() : 0;
        if (created || lms > curMs) await updateDoc(cref, { lastMessage: { text: previewText(bkUnpack(last)), ts: lts || Timestamp.now(), from: last.from || me, imported: true } }).catch(() => {});
      }
    } catch (e) { console.warn('restore chat', c.id, e); failed++; if (e && e.code === 'permission-denied') rulesBlocked = true; }
  }
  // names and the other small settings kept on this device
  try {
    const nick = Object.assign({}, b.contactNames || {}, contactNicknames);
    Object.assign(contactNicknames, nick); localStorage.setItem('velo:nicknames', JSON.stringify(contactNicknames));
    Object.keys(b.contactNames || {}).forEach(uid => { if (!(state.me.contactNames || {})[uid]) updateDoc(doc(db, 'veloUsers', me), { ['contactNames.' + uid]: b.contactNames[uid] }).catch(() => {}); });
    const s = b.settings || {};
    Object.keys(s).forEach(k => { if (bkKeepKey(k) && localStorage.getItem(k) === null) localStorage.setItem(k, s[k]); });
    if (typeof loadCallLog === 'function') { loadCallLog(); renderCallsList(); }
    if (typeof loadChannels === 'function') { loadChannels(); if (typeof renderChannelsList === 'function') renderChannelsList(); }
  } catch (e) { /* settings are best-effort */ }
  bk.busy = false; bkPending = null;
  byId('rsBar').style.width = '100%';
  const stopped = bk.cancel;
  const nothing = !chatsBack && !msgsBack;
  rsSet(stopped ? 'Restore stopped' : nothing && !failed ? 'Already up to date' : 'Restore complete',
    '<div class="rs-done">' + (nothing && !failed ? '' : '<div class="fp-check" aria-hidden="true"><svg viewBox="0 0 120 120"><circle class="ring" cx="60" cy="60" r="56"/><path class="tick" d="M36 62.5 53 79l32-37"/></svg></div>') +
    '<div class="rs-sum"><div><b>' + chatsBack + '</b><span>chats brought back</span></div><div><b>' + msgsBack.toLocaleString() + '</b><span>messages restored</span></div></div>' +
    (nothing && !failed ? '<p class="rs-warn">Every chat and message in this backup is already here.</p>' : '') +
    (failed ? '<p class="rs-warn">' + (rulesBlocked ? "Some messages couldn't be restored because the Firestore rules refused them — publish the latest firestore.rules and run the restore again." : failed + ' item' + (failed === 1 ? '' : 's') + " couldn't be restored — check your connection and run it again.") + '</p>' : '') + '</div>',
    { hideGo: true, cancel: 'Done' });
  renderChatList(byId('chatSearch').value);
}
byId('restoreCancel').addEventListener('click', () => { if (bk.busy) { bk.cancel = true; byId('restoreCancel').disabled = true; return; } hideModal('restoreModal'); bkPending = null; });
byId('restoreGo').addEventListener('click', () => { if (bkPending && !bk.busy) { byId('restoreCancel').disabled = false; bkRestore(bkPending); } });
byId('restoreDriveBtn').addEventListener('click', restoreFromGoogleDrive);
byId('restoreFileBtn').addEventListener('click', () => byId('restoreFileInput').click());
byId('restoreFileInput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; bkReadFile(f); });
byId('driveBackupBtn').addEventListener('click', () => veloBackupNow(false));
byId('backupFileBtn').addEventListener('click', backupToDevice);
setInterval(() => { if (pendingOpenChat) tryOpenPending(); }, 700);          // a tapped notification opens its chat as soon as the chats have loaded
byId('toggleBackupMedia').checked = bkIncludeMedia();
byId('toggleBackupMedia').addEventListener('change', (e) => localStorage.setItem('velo:backupMedia', e.target.checked ? '1' : '0'));
refreshBackupStatus();

let authReady = false;
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    pushLogout();
    detachAllListeners();
    state.me = null;
    if (window.__bizLeave) window.__bizLeave();
    stopBanWatch();
    if (!authReady) { authReady = true; window.__veloBooted = true; hideSplash(); }
    return;
  }
  let snap = null, failed = false;
  try {
    try { snap = await getDocFromCache(doc(db, 'veloUsers', user.uid)); } catch (e) { snap = null; }
    if (snap && snap.exists()) {
      getDoc(doc(db, 'veloUsers', user.uid)).then((s) => { if (s && s.exists() && state.me && state.me.uid === user.uid) Object.assign(state.me, s.data()); }).catch(() => {});
    } else { snap = await getDoc(doc(db, 'veloUsers', user.uid)); }
  } catch (e) { console.error(e); failed = true; }
  const hasProfile = !!(snap && snap.exists());
  if (hasProfile) state.me = Object.assign({ uid: user.uid }, snap.data());
  if (authReady) return;
  authReady = true;
  const verified = localStorage.getItem('velo:verified:' + user.uid) === '1';
  if (hasProfile && verified) {
    splashLoggedIn();
    enterApp({ onFirstLoad: () => { try { localStorage.setItem('velo:warm', '1'); } catch (e) {} hideSplash(); } });
    return;
  }
  // Signed in with Google but never finished Velo sign-up/login (all steps + SMS code are required) -> start clean.
  state.me = null;
  if (failed) toast('Could not reach Velo — check your connection.');
  else signOut(auth).catch(() => {});
  hideSplash();
});

// Real viewport height, kept in sync with what's actually visible — the
// `dvh` CSS unit alone isn't reliably updated by every mobile browser on
// first paint (especially with body scrolling locked), so this is the
// belt-and-suspenders fix that makes the bottom nav sit flush every time.
function setRealVH() {
  document.documentElement.style.setProperty('--vh', (window.innerHeight * 0.01) + 'px');
}
setRealVH();
window.addEventListener('resize', setRealVH);
window.addEventListener('orientationchange', () => setTimeout(setRealVH, 60));

(function boot() {
  const savedTheme = localStorage.getItem('velo:theme') || 'system';
  setTheme(savedTheme);
  const savedBackup = localStorage.getItem('velo:backup') || 'daily';
  $$('#backupSeg button').forEach(b => b.classList.toggle('active', b.dataset.backup === savedBackup));
})();

(function bootLayout() {
  document.body.classList.toggle('desk', isDesktop());
  const mqScheme = window.matchMedia('(prefers-color-scheme: light)');
  const onScheme = () => { if (document.body.getAttribute('data-theme') === 'system') setTheme('system'); };
  if (mqScheme.addEventListener) mqScheme.addEventListener('change', onScheme);
})();

byId('gwaitCancel').addEventListener('click', () => { googleAttempt++; hideModal('googleWaitModal'); $$('#googleSignInBtn, #googleSignInBtnReg, #googleEditBtn, #googleEditBtnReg').forEach(b => setBtnLoading(b, false)); });
byId('toggleLastSeen').addEventListener('change', () => presenceWrite(!document.hidden));
if (byId('profileEditRow')) byId('profileEditRow').addEventListener('click', editFriendName);


/* ================= Velo Business ================= */
(() => {
const K = 'kvb', $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const D = {
  labels: [{ n: 'New Lead', c: '#5b9bff' }, { n: 'Pending Payment', c: '#f5a623' }, { n: 'Order Shipped', c: '#33d17a' }, { n: 'VIP', c: '#c084fc' }],
  cl: {}, assign: {}, orders: [], products: [], autoLog: {},
  qr: [{ k: 'hi', t: 'Hi! Thanks for contacting us. How can we help?' }, { k: 'hours', t: 'We are open every day. Message us anytime.' }],
  auto: { w: { on: false, t: 'Hi! Thanks for reaching out. We will reply shortly.' }, a: { on: false, t: 'We are closed right now and will reply when we open.' } },
  prof: { name: '', cat: 'Retail', open: '09:00', close: '18:00', addr: '', email: '', cur: 'USD', pay: '', ver: 'none' }
};
const mk = (j = {}) => {
  const c = JSON.parse(JSON.stringify(D)), ja = j.auto || {};
  const r = { ...c, ...j, auto: { w: { ...c.auto.w, ...(ja.w || {}) }, a: { ...c.auto.a, ...(ja.a || {}) } }, prof: { ...c.prof, ...(j.prof || {}) } };
  ['cl', 'assign', 'autoLog'].forEach(k => { if (!r[k] || typeof r[k] !== 'object' || Array.isArray(r[k])) r[k] = {}; });
  ['labels', 'orders', 'products', 'qr'].forEach(k => { if (!Array.isArray(r[k])) r[k] = c[k]; });
  delete r.notes; return r;
};
let S = mk();
const save = () => {
  const ks = Object.keys(S.autoLog);                       // keep the auto-reply log small
  if (ks.length > 300) ks.sort((a, b) => (S.autoLog[a].t || 0) - (S.autoLog[b].t || 0)).slice(0, ks.length - 300).forEach(k => delete S.autoLog[k]);
  try { localStorage.setItem(uid ? 'kvb:' + uid : K, JSON.stringify(S)); } catch { toast('Storage full — remove a product image'); }
  clearTimeout(saveT); saveT = setTimeout(cloudSave, 700);
};
const toast = m => { const d = document.createElement('div'); d.className = 'biz-toast'; d.textContent = m; document.body.append(d); setTimeout(() => d.remove(), 2200); };
const fmt = n => `${S.prof.cur} ${(+n).toFixed(2)}`;
const STOCK = { in: 'In stock', low: 'Low stock', out: 'Out of stock' };
/* Customers are your one-to-one chats, kept by chat id — so renaming a friend never loses their labels. */
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const lastTs = c => (c && c.lastMessage ? tsMillis(c.lastMessage.ts) : 0);
const cust = () => Object.values(chats).filter(c => c && !c.isGroup && !c.isNote).sort((a, b) => lastTs(b) - lastTs(a));
const nm = id => (chats[id] ? chatDisplayName(chats[id]) : '') || 'Customer';
const cid = () => (state.currentChatId && chats[state.currentChatId] ? state.currentChatId : '');
const hasLbl = (id, n) => own(S.cl, id) && S.cl[id].includes(n);
const lblOf = id => (own(S.cl, id) ? S.cl[id] : []).map(x => S.labels.find(l => l.n === x)).filter(Boolean);
const okColor = c => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#5b9bff');
const pill = l => `<span class="biz-lbl" style="color:${okColor(l.c)};border-color:${okColor(l.c)}">${esc(l.n)}</span>`;
const ordsOf = id => S.orders.filter(o => (o.c ? o.c === id : o.n === nm(id)));
const payPend = id => hasLbl(id, 'Pending Payment') || ordsOf(id).some(o => !o.paid);
/* open hours — works for night shifts too (e.g. 20:00–02:00); same open and close time means open all day */
const isOpen = () => {
  const d = new Date(), m = d.getHours() * 60 + d.getMinutes(), t = x => { const [h, k] = String(x || '').split(':'); return (+h || 0) * 60 + (+k || 0); };
  const o = t(S.prof.open), c = t(S.prof.close);
  return o === c ? true : o < c ? (m >= o && m < c) : (m >= o || m < c);
};
let popKind = '', uid = '', saveT = 0, prodSnap = {}, cloudErr = false;

const J = a => a.join('\n');
/* sends straight to a chat (not through the composer), so a draft or a reply you are writing is left alone */
async function send(text, id = cid()) {
  if (!id) { toast('Open a chat first'); return false; }
  const ok = await sendTextTo(id, text);
  if (!ok) toast('Could not send — check your connection.');
  return ok;
}
const chip = (id, l) => { const on = hasLbl(id, l.n), c = okColor(l.c); return `<button class="biz-chip ${on ? 'on' : ''}" data-a="tg" data-n="${esc(id)}" data-l="${esc(l.n)}" style="${on ? `background:${c};border-color:${c}` : ''}">${esc(l.n)}</button>`; };

/* ---------- views ---------- */
const ICONS = {
  chev: '<path d="M9 6l6 6-6 6"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  tag: '<path d="M3 3h8.2a2 2 0 0 1 1.4.6l8 8a2 2 0 0 1 0 2.8l-6.2 6.2a2 2 0 0 1-2.8 0l-8-8A2 2 0 0 1 3 11.2V3z"/><circle cx="7.5" cy="7.5" r="1.2"/>',
  bag: '<path d="M6 7h12l1 13H5L6 7z"/><path d="M9 7a3 3 0 0 1 6 0"/>',
  bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/>',
  chart: '<path d="M5 20v-7M12 20V5M19 20v-10"/>',
  store: '<path d="M4 9l1.5-5h13L20 9v11H4V9z"/><path d="M4 9a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0A2.7 2.7 0 0 0 20 9M10 20v-5h4v5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
  receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z"/><path d="M9 8h6M9 12h6"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  send: '<path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  status: '<circle cx="12" cy="12" r="9" stroke-dasharray="3.5 3"/><circle cx="12" cy="12" r="3.5"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  box: '<path d="M3 7l9-4 9 4v10l-9 4-9-4V7zM3 7l9 4 9-4M12 11v10"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>'
};
document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${Object.entries(ICONS).map(([k, v]) => `<symbol id="i-${k}" viewBox="0 0 24 24">${v}</symbol>`).join('')}</svg>`);
const ic = (n, c = '') => `<svg class="bi ${c}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const head = () => '';
const empty = (i, t, sub) => `<div class="biz-empty">${ic(i)}<b>${t}</b><span>${sub}</span></div>`;

const V = {};
V.crm = () => `${head('tag', 'Labels &amp; CRM', 'Organize customers with color-coded labels')}
<div class="biz-card"><h4>Labels</h4>${S.labels.map((l, i) => `<span class="biz-lblrow">${pill(l)}<button class="biz-ib sm" data-a="dl" data-i="${i}" aria-label="Remove label ${esc(l.n)}">${ic('trash')}</button></span>`).join('') || '<p class="muted">No labels yet — add your first one below.</p>'}
<div class="biz-row" style="margin-top:12px"><input class="biz-in" id="nl" maxlength="24" placeholder="New label name" style="flex:1;margin:0"><input type="color" id="nc" value="#5b9bff" aria-label="Label color"><button class="biz-b" data-a="al">Add label</button></div></div>
<div class="biz-card"><h4>Customers</h4><p class="muted" style="margin:-4px 0 10px">Tap a name to open the chat. Labels show in your chat list, and you can filter the list by label.</p>${cust().map(c => `<div class="biz-custrow"><button class="biz-cname" data-a="oc" data-n="${esc(c.id)}">${esc(nm(c.id))}${ic('chev')}</button><div>${S.labels.map(l => chip(c.id, l)).join('')}</div></div>`).join('') || empty('user', 'No customers yet', 'Customers appear here once you have chats.')}</div>`;

const itemImg = p => { const src = safeMediaSrc(p.img, 'image'); return src ? `<img src="${src}" alt="">` : `<div class="ph">${ic('image')}</div>`; };
V.catalog = () => `<div class="biz-card biz-cathead"><div><h4>Your store</h4><span class="muted">${S.products.length} item${S.products.length === 1 ? '' : 's'} · customers see these in your chat</span></div><button class="biz-b" data-a="np">${ic('plus')}Add item</button></div>
${S.products.length ? `<div class="biz-grid">${S.products.map((p, i) => `<div class="biz-card biz-prod">${itemImg(p)}<b>${esc(p.t)}</b><span class="biz-price">${fmt(p.p)}</span><span class="biz-stock ${p.s}">${STOCK[p.s]}</span>${p.d ? `<span class="biz-pd">${esc(p.d)}</span>` : ''}<div class="biz-row" style="margin-top:8px"><button class="biz-b" data-a="sp" data-i="${i}">${ic('send')}Share${cid() ? ' to ' + esc(nm(cid())) : ''}</button><button class="biz-ib" data-a="ep" data-i="${i}" aria-label="Edit item">${ic('edit')}</button><button class="biz-ib" data-a="dp" data-i="${i}" aria-label="Delete item">${ic('trash')}</button></div></div>`).join('')}</div>` : empty('box', 'No items yet', 'Tap “Add item” to put your first product in your store.')}`;

V.auto = () => `${head('bolt', 'Automations', 'Quick replies, welcome and away messages')}
<div class="biz-card"><h4>Quick replies</h4><p class="muted">Type / in any chat, then pick a shortcut.</p>
${S.qr.map((q, i) => `<div class="biz-row" style="margin-bottom:8px"><span><b>/${esc(q.k)}</b> <span class="muted">${esc(q.t)}</span></span><button class="biz-ib" data-a="dq" data-i="${i}" aria-label="Delete quick reply">${ic('trash')}</button></div>`).join('')}
<input class="biz-in" id="qk" maxlength="20" placeholder="Shortcut (e.g. price)"><textarea class="biz-in" id="qt" maxlength="500" placeholder="Message"></textarea><button class="biz-b" data-a="aq">Add quick reply</button></div>
<div class="biz-card"><h4>Welcome message</h4><p class="muted">Sent once, to a new customer, when they first message you.</p><label class="biz-sw"><input type="checkbox" id="wo" ${S.auto.w.on ? 'checked' : ''}> Send to new customers</label><textarea class="biz-in" id="wt" maxlength="500" style="margin-top:8px">${esc(S.auto.w.t)}</textarea></div>
<div class="biz-card"><h4>Away message</h4><p class="muted">Sent when a customer writes outside ${esc(S.prof.open)}–${esc(S.prof.close)} (set in Business profile) — at most once every 12 hours for each customer.</p><label class="biz-sw"><input type="checkbox" id="ao" ${S.auto.a.on ? 'checked' : ''}> Send when closed</label><textarea class="biz-in" id="at" maxlength="500" style="margin-top:8px">${esc(S.auto.a.t)}</textarea></div>
<p class="muted biz-note">Changes save automatically. Automatic replies are sent from this device while Velo Business is open.</p>
<button class="biz-b" data-a="sa">Save automations</button>`;

V.stats = () => {
  const inv = S.orders.reduce((a, o) => a + (+o.a || 0), 0), paid = S.orders.filter(o => o.paid).reduce((a, o) => a + (+o.a || 0), 0), ns = cust().map(c => c.id), mx = Math.max(1, ...S.labels.map(l => ns.filter(n => hasLbl(n, l.n)).length));
  return `${head('chart', 'Analytics', 'Conversations, invoices and customers at a glance')}<div class="biz-grid">
<div class="biz-card biz-kpi"><i>${ic('chat')}</i><span class="muted">Conversations</span><div class="biz-stat">${ns.length}</div></div>
<div class="biz-card biz-kpi"><i>${ic('receipt')}</i><span class="muted">Invoiced</span><div class="biz-stat">${fmt(inv)}</div></div>
<div class="biz-card biz-kpi"><i>${ic('check')}</i><span class="muted">Paid</span><div class="biz-stat">${fmt(paid)}</div></div>
<div class="biz-card biz-kpi"><i>${ic('clock')}</i><span class="muted">Awaiting payment</span><div class="biz-stat">${S.orders.filter(o => !o.paid).length}</div></div></div>
<div class="biz-card"><h4>Customers by label</h4>${S.labels.map(l => { const c = ns.filter(n => hasLbl(n, l.n)).length; return `<div class="biz-row">${pill(l)}<b>${c}</b></div><div class="biz-bar"><i style="width:${c / mx * 100}%;background:${okColor(l.c)}"></i></div>`; }).join('')}</div>
<div class="biz-card"><h4>Catalog</h4><p class="muted">${S.products.length} products · ${S.products.filter(p => p.s === 'out').length} out of stock</p></div>`;
};

V.profile = () => { const p = S.prof, f = (id, l, v, t = 'text') => `<label class="muted">${l}</label><input class="biz-in" id="p_${id}" type="${t}" value="${esc(v)}">`;
  return `${head('store', 'Business profile', 'Details customers see, plus app shortcuts')}<div class="biz-card">
${f('name', 'Business name', p.name)}<label class="muted">Category</label><select class="biz-in" id="p_cat">${['Retail', 'Food & Beverage', 'Services', 'Fashion', 'Electronics', 'Health & Beauty', 'Education', 'Other'].map(c => `<option ${c === p.cat ? 'selected' : ''}>${c}</option>`).join('')}</select>
<div class="biz-row"><div style="flex:1">${f('open', 'Opens', p.open, 'time')}</div><div style="flex:1">${f('close', 'Closes', p.close, 'time')}</div></div>
${f('addr', 'Physical address', p.addr)}${f('email', 'Support email', p.email, 'email')}${f('cur', 'Currency code', p.cur)}${f('pay', 'Payment page URL (for payment links)', p.pay, 'url')}
<button class="biz-b" data-a="sv">Save profile</button></div>
`; };


V.orders = () => S.orders.length ? S.orders.slice().reverse().map(o => `<div class="biz-card"><div class="biz-row"><b>${esc(o.id)}</b>${o.paid ? '<span class="biz-lbl" style="color:var(--success);border-color:var(--success)">Paid</span>' : '<span class="biz-lbl" style="color:#f5a623;border-color:#f5a623">Awaiting payment</span>'}</div><p class="muted">${esc(o.n)} · ${esc(o.d)}</p><div class="biz-row"><b>${fmt(o.a)}</b>${o.paid ? '' : `<button class="biz-b" data-a="pd" data-id="${esc(o.id)}">${ic('check')}Mark paid</button>`}</div></div>`).join('') : empty('receipt', 'No orders yet', 'Invoices and payment requests you send in chats appear here.');

/* ---------- pages + Business hub (wired into the app's own showScreen / goBack) ---------- */
const body = $('#bizPageBody'), TITLES = { profile: 'Business profile', catalog: 'Product catalog', orders: 'Orders', crm: 'Labels & CRM', auto: 'Automations', stats: 'Analytics' };
let view = '', backTo = 'screen-business';
const re = () => { if (view && V[view]) body.innerHTML = V[view](); paintFilterChips(); deco(); };
function openPage(v, back) { view = v; backTo = back || 'screen-business'; $('#bizPageTitle').textContent = TITLES[v]; body.innerHTML = V[v](); showScreen('screen-biz-page'); $('#screen-biz-page').scrollTop = 0; }
$('#bizPageBack').addEventListener('click', () => goBack(backTo));
const autoSub = () => { const on = [S.auto.w.on && 'welcome', S.auto.a.on && 'away'].filter(Boolean); return on.length ? 'On: ' + on.join(' & ') + ' message' : 'Quick replies, welcome & away messages'; };
const HUB = [['profile', 'store', 'Business profile', () => S.prof.name || 'Name, hours, address, verification'], ['catalog', 'bag', 'Product catalog', () => `${S.products.length} item${S.products.length === 1 ? '' : 's'}`], ['orders', 'receipt', 'Orders', () => `${S.orders.filter(o => !o.paid).length} awaiting payment`], ['crm', 'tag', 'Labels & CRM', () => `${S.labels.length} labels · organize customers`], ['auto', 'bolt', 'Automations', autoSub], ['stats', 'chart', 'Analytics', () => 'Conversations and sales']];
function renderHub() {
  const p = S.prof;
  $('#bizHubCard').innerHTML = `<div class="biz-idcard"><img src="icon.png" alt="" class="biz-idlogo"><div><b>${esc(p.name || 'Your business')}</b><span>${esc(p.cat)}</span></div></div>`;
  $('#bizHubList').innerHTML = HUB.map(([v, i, t, s]) => `<button class="action-row" data-open="${v}"><span class="ic">${ic(i)}</span><div class="tx"><div class="t1">${t}</div><div class="t2">${esc(s())}</div></div><span class="chev">${ic('chev')}</span></button>`).join('') + `<p class="biz-hint">${ic('info')}<span>In any chat, tap <b>+</b> to send a product card, an invoice or a payment link, or to open customer orders &amp; carts.</span></p>`;
}
$('#bizHubList').addEventListener('click', e => { const t = e.target.closest('[data-open]'); if (t) openPage(t.dataset.open, 'screen-business'); });
SCREEN_PRERENDER['screen-business'] = renderHub;
$('#openLabelsSettings').addEventListener('click', () => openPage('crm', 'screen-settings'));
$('#openAutoSettings').addEventListener('click', () => openPage('auto', 'screen-settings'));


/* ---------- chat list: label badges + filters (Assigned to me, Payment Pending, one chip per label) ---------- */
const lb = $('#chatListBody'), fr = $('#chatFilters');
lb.insertAdjacentHTML('afterend', '<div class="biz-fempty" id="bizFilterEmpty" hidden>No chats match this filter.</div>');
function deco() {
  const f = document.body.dataset.bf || '';
  let total = 0, shown = 0;
  $$('.chat-row', lb).forEach(r => {
    const id = r.dataset.chat; if (!id) return;
    const c = chats[id], isCust = !!c && !c.isGroup && !c.isNote;
    $('.biz-lbls', r)?.remove();
    const ls = isCust ? lblOf(id) : [];
    if (ls.length) ($('.mid', r) || r).insertAdjacentHTML('beforeend', `<div class="biz-lbls">${ls.map(pill).join('')}</div>`);
    const hide = !!f && (!isCust || (f === 'assigned' && !S.assign[id]) || (f === 'pay' && !payPend(id)) || (f.startsWith('l:') && !hasLbl(id, f.slice(2))));
    r.classList.toggle('biz-hide', hide);
    total++; if (!hide) shown++;
  });
  const em = $('#bizFilterEmpty'); if (em) em.hidden = !(f && total && !shown);
}
new MutationObserver(() => deco()).observe(lb, { childList: true });
function paintFilterChips() {
  let f = document.body.dataset.bf || '';
  if (f.startsWith('l:') && !S.labels.some(l => l.n === f.slice(2))) { f = ''; document.body.dataset.bf = ''; }   // that label was deleted
  $$('.fchip[data-bf]', fr).forEach(b => b.remove());
  const chips = [['assigned', 'Assigned to me'], ['pay', 'Payment Pending'], ...S.labels.map(l => ['l:' + l.n, l.n])];
  fr.insertAdjacentHTML('beforeend', chips.map(([k, t]) => `<button class="fchip${f === k ? ' active' : ''}" data-bf="${esc(k)}">${esc(t)}</button>`).join(''));
  if (f) $$('.fchip:not([data-bf])', fr).forEach(b => b.classList.remove('active'));
}
fr.addEventListener('click', e => {
  const b = e.target.closest('.fchip'); if (!b) return;
  const bf = b.dataset.bf || '';
  if (!bf) { document.body.dataset.bf = ''; $$('.fchip[data-bf]', fr).forEach(x => x.classList.remove('active')); deco(); return; }   // All / Unread / Groups clear ours
  if (document.body.dataset.bf === bf) { $('[data-f="all"]', fr).click(); return; }                                                 // tap an active chip again to clear it
  $('[data-f="all"]', fr).click();                                                                                                   // reset the app's own filter first
  document.body.dataset.bf = bf;
  $$('.fchip', fr).forEach(x => x.classList.toggle('active', x === b));
  deco();
}, true);
paintFilterChips();

/* ---------- chat: attach menu, quick replies, notes, side panel ---------- */
const sc = $('#screen-chat'), comp = $('.composer', sc);
comp.insertAdjacentHTML('beforebegin', '<div class="biz-popwrap"><div class="biz-pop" id="bizPop" hidden></div></div>');
const pop = (html, kind = '') => { const p = $('#bizPop'); p.innerHTML = html; p.hidden = !html; popKind = kind; };
/* the business tools (customer orders, product card, invoice, payment link) live in the composer's "+" sheet */
$('#attachSheet').addEventListener('click', e => { if (e.target.closest('[data-a]')) closeOpenSheet(); });
$('#msgInput').addEventListener('input', e => {
  const v = e.target.value;
  if (v[0] !== '/') { if (popKind === 'qr') pop(''); return; }
  const m = S.qr.map((q, i) => [q, i]).filter(([q]) => q.k.startsWith(v.slice(1).toLowerCase()));
  pop(m.map(([q, i]) => `<button data-a="qr" data-i="${i}">/${esc(q.k)}<small>${esc(q.t)}</small></button>`).join(''), 'qr');
});
document.addEventListener('click', e => { if (!e.target.closest('#bizPop,#msgInput')) $('#bizPop').hidden = true; }, true);

/* Customer details: lives in the friend's Profile screen (open / close with the row) */
const custKey = () => (state.currentProfileId && chats[state.currentProfileId] ? state.currentProfileId : '');
const panelHTML = () => { const id = custKey(); if (!id) return ''; const os = ordsOf(id);
  return `<div class="biz-card"><button class="biz-chip ${S.assign[id] ? 'on' : ''}" data-a="as" data-n="${esc(id)}" style="${S.assign[id] ? 'background:var(--accent-2)' : ''}">${S.assign[id] ? 'Assigned to me' : 'Assign to me'}</button></div>
<div class="biz-card"><h4>Labels</h4>${S.labels.map(l => chip(id, l)).join('')}</div>
<div class="biz-card"><h4>Orders</h4>${os.map(o => `<div class="biz-row" style="margin-bottom:6px"><span>${esc(o.id)} · ${fmt(o.a)}<br><span class="muted">${esc(o.d)}</span></span>${o.paid ? '<span class="biz-lbl" style="color:var(--success);border-color:var(--success)">Paid</span>' : `<button class="biz-b" data-a="pd" data-id="${esc(o.id)}">Mark paid</button>`}</div>`).join('') || '<p class="muted">No orders yet.</p>'}</div>`; };
$('#profileCreateGroup').insertAdjacentHTML('beforebegin', `<button class="action-row" id="bizCustToggle" aria-expanded="false" aria-controls="bizCustBody"><span class="ic">${ic('user')}</span><div class="tx"><div class="t1">Customer details</div><div class="t2">Labels and orders</div></div><span class="chev">${ic('chev')}</span></button><div id="bizCustBody" class="biz-cust" hidden></div>`);
const custBody = $('#bizCustBody'), custBtn = $('#bizCustToggle');
const drawCust = () => { if (!custBody.hidden) custBody.innerHTML = panelHTML(); };
const setCust = open => { custBody.hidden = !open; custBtn.setAttribute('aria-expanded', String(open)); if (open) custBody.innerHTML = panelHTML(); };
custBtn.addEventListener('click', () => setCust(custBody.hidden));
/* called by the app each time a friend's Profile opens: start collapsed, and only show this for one-to-one chats */
window.__bizProfile = chat => { setCust(false); custBtn.classList.toggle('hidden', !chat || chat.isGroup || chat.isNote); };

/* ---------- actions ---------- */
const link = o => S.prof.pay ? `${S.prof.pay}${S.prof.pay.includes('?') ? '&' : '?'}ref=${encodeURIComponent(o.id)}&amount=${o.a}` : '';
const addLbl = (id, l) => { if (!S.labels.some(x => x.n === l)) return; const a = S.cl[id] = own(S.cl, id) ? S.cl[id] : []; if (!a.includes(l)) a.push(l); };
const rmLbl = (id, l) => { if (!hasLbl(id, l)) return; S.cl[id] = S.cl[id].filter(x => x !== l); if (!S.cl[id].length) delete S.cl[id]; };
const val = id => $('#' + id)?.value.trim() || '';
const nextId = pre => { let n = 1000; S.orders.forEach(o => { const m = String(o.id).match(new RegExp('^' + pre + '-(\\d+)$')); if (m) n = Math.max(n, +m[1]); }); return pre + '-' + (n + 1); };
function readAuto() {
  S.auto.w = { on: !!$('#wo')?.checked, t: val('wt').slice(0, 500) };
  S.auto.a = { on: !!$('#ao')?.checked, t: val('at').slice(0, 500) };
  save();
}
function readProfile(loud) {
  const p = S.prof, g = k => val('p_' + k);
  p.name = g('name').slice(0, 60); p.cat = g('cat') || p.cat; p.open = g('open') || p.open; p.close = g('close') || p.close;
  p.addr = g('addr').slice(0, 160); p.email = g('email').slice(0, 120);
  const code = g('cur').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  if (code.length === 3) p.cur = code; else if (loud && g('cur')) toast('Currency code is 3 letters, e.g. USD or LKR');
  const pay = g('pay');
  if (!pay) p.pay = ''; else if (/^https?:\/\/\S+$/i.test(pay)) p.pay = pay; else if (loud) toast('Payment page must start with https://');
  save(); if (loud) toast('Profile saved');
}
const NOSAVE = new Set(['oc', 'sp', 'pk', 'qr', 'm-orders', 'm-prod', 'm-inv', 'm-link']);   // actions that don't change saved data
const A = {
  oc: (t, i, n) => { if (chats[n]) openChat(n); },
  dl: (t, i) => { const l = S.labels[i]; if (!l) return; S.labels.splice(i, 1); Object.keys(S.cl).forEach(k => rmLbl(k, l.n)); re(); },
  al: () => {
    const n = val('nl').slice(0, 24);
    if (!n) return toast('Type a label name');
    if (S.labels.some(l => l.n.toLowerCase() === n.toLowerCase())) return toast('That label already exists');
    if (S.labels.length >= 30) return toast('You can have up to 30 labels');
    S.labels.push({ n, c: okColor($('#nc')?.value) }); re();
  },
  tg: (t, i, n) => { const l = t.dataset.l; if (!S.labels.some(x => x.n === l) || !chats[n]) return; hasLbl(n, l) ? rmLbl(n, l) : addLbl(n, l); re(); drawCust(); },
  as: (t, i, n) => { if (S.assign[n]) delete S.assign[n]; else S.assign[n] = true; drawCust(); deco(); },
  pd: t => {
    const o = S.orders.find(x => x.id === t.dataset.id); if (!o) return;
    o.paid = true;
    const id = o.c || (cust().find(c => nm(c.id) === o.n) || {}).id;
    if (id && !ordsOf(id).some(x => !x.paid)) rmLbl(id, 'Pending Payment');           // nothing left to pay → clear the label
    drawCust(); drawOrders(); re(); deco();
  },
  np: () => openItem(-1),
  ep: (t, i) => openItem(i),
  dp: (t, i) => { const p = S.products[i]; if (!p) return; confirmAction('Delete this item?', '“' + p.t + '” will be removed from your store.', () => { const k = S.products.indexOf(p); if (k >= 0) S.products.splice(k, 1); save(); re(); toast('Item deleted'); }, 'Delete'); },
  'm-orders': () => openOrders(),
  oa: t => {
    const id = cid(), m = id && findMsg(id, t.dataset.mid);
    if (!m || m.kind !== 'order' || S.orders.some(o => o.id === m.orderId)) return;
    S.orders.push({ id: m.orderId, c: id, n: nm(id), d: orderLine(m), a: Number(m.total) || 0, paid: false });
    addLbl(id, 'Pending Payment');
    toast('Added to orders');
    renderThread(); deco(); drawOrders();
  },
  sp: async (t, i) => { const id = cid(), p = S.products[i]; if (!id) return toast('Open a chat first'); if (p && await send(prodText(p), id)) toast('Shared to ' + nm(id)); },
  aq: () => {
    const k = val('qk').replace(/^\//, '').replace(/\s+/g, '').toLowerCase().slice(0, 20), m = val('qt');
    if (!k || !m) return toast('Add a shortcut and a message');
    if (S.qr.some(q => q.k === k)) return toast('That shortcut already exists');
    S.qr.push({ k, t: m.slice(0, 500) }); re();
  },
  dq: (t, i) => { S.qr.splice(i, 1); re(); },
  sa: () => { readAuto(); toast(S.auto.w.on && !S.auto.w.t || S.auto.a.on && !S.auto.a.t ? 'Turned on, but a message is empty — it will not be sent' : 'Automations saved'); },
  sv: () => readProfile(true),
  qr: (t, i) => { const x = $('#msgInput'); x.value = S.qr[i].t; x.dispatchEvent(new Event('input', { bubbles: true })); pop(''); x.focus(); },
  'm-prod': () => pop(S.products.map((p, i) => `<button data-a="pk" data-i="${i}">${esc(p.t)}<small>${fmt(p.p)} · ${STOCK[p.s]}</small></button>`).join('') || '<small style="padding:10px">Add products in the Catalog first.</small>'),
  pk: async (t, i) => { const p = S.products[i]; pop(''); if (p) await send(prodText(p)); },
  'm-inv': () => pop('<input class="biz-in" id="iv_d" placeholder="What is it for?"><input class="biz-in" id="iv_a" type="number" min="0" step="0.01" placeholder="Amount"><button class="biz-b" data-a="inv">Send invoice</button>'),
  inv: async () => {
    const id = cid(), d = val('iv_d'), a = parseFloat(val('iv_a'));
    if (!id) return toast('Open a chat first');
    if (!d || isNaN(a) || a < 0) return toast('Add a description and amount');
    const o = { id: nextId('INV'), c: id, n: nm(id), d, a: Math.round(a * 100) / 100, paid: false }, l = link(o);
    if (!(await send(J([`Invoice ${o.id}`, d, `Total ${fmt(o.a)}`, ...(l ? ['Pay: ' + l] : [])]), id))) return;   // only record it once it was really sent
    S.orders.push(o); addLbl(id, 'Pending Payment'); pop(''); deco(); save();
  },
  'm-link': () => pop('<input class="biz-in" id="iv_a" type="number" min="0" step="0.01" placeholder="Amount"><button class="biz-b" data-a="pl">Send payment link</button>'),
  pl: async () => {
    const id = cid(), a = parseFloat(val('iv_a'));
    if (!id) return toast('Open a chat first');
    if (isNaN(a) || a < 0) return toast('Add an amount');
    if (!S.prof.pay) return toast('Set a payment page URL in Business profile');
    const o = { id: nextId('PAY'), c: id, n: nm(id), d: 'Payment link', a: Math.round(a * 100) / 100, paid: false };
    if (!(await send(`Payment request ${fmt(o.a)}: ${link(o)}`, id))) return;
    S.orders.push(o); addLbl(id, 'Pending Payment'); pop(''); deco(); save();
  }
};
const prodText = p => J([p.t, fmt(p.p), STOCK[p.s], ...(p.d ? [p.d] : [])]);
document.addEventListener('click', e => { const t = e.target.closest('[data-a]'); const key = t && t.dataset.a; const f = key && own(A, key) && A[key]; if (f) { f(t, +t.dataset.i, t.dataset.n); if (!NOSAVE.has(key)) save(); } });
/* Automations and Business profile save as you type / change, so nothing is lost if you leave the page */
body.addEventListener('input', e => { if (view === 'auto' && e.target.matches('#wo,#wt,#ao,#at')) readAuto(); });
body.addEventListener('change', e => {
  if (view === 'auto' && e.target.matches('#wo,#wt,#ao,#at')) readAuto();
  if (view === 'profile' && e.target.matches('[id^="p_"]')) readProfile(false);
});
/* ---------- store items: add / edit with a photo, price, availability and description ---------- */
$('#cropModal').insertAdjacentHTML('beforebegin', `
<div class="modal-wrap" id="bizItemModal"><div class="modal-card">
  <h3 id="itTitle">Add item</h3>
  <div class="it-photo-row"><button type="button" class="it-photo" id="itPhotoBtn" aria-label="Choose a photo"></button>
    <div class="it-photo-acts"><button type="button" class="biz-b ghost" id="itPhotoPick">${ic('image')}Choose photo</button><button type="button" class="biz-b ghost hidden" id="itPhotoDel">Remove photo</button></div></div>
  <input type="file" accept="image/*" id="it_i" class="hidden">
  <label class="muted" for="it_t">Item name</label><input class="biz-in" id="it_t" maxlength="60" placeholder="e.g. Cotton T-shirt" autocomplete="off">
  <div class="biz-row"><div style="flex:1"><label class="muted" for="it_p">Price</label><input class="biz-in" id="it_p" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00"></div>
    <div style="flex:1"><label class="muted" for="it_s">Availability</label><select class="biz-in" id="it_s">${Object.entries(STOCK).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div></div>
  <label class="muted" for="it_d">Description <span>(optional)</span></label><textarea class="biz-in" id="it_d" maxlength="200" rows="3" placeholder="Size, colour, what’s included…"></textarea>
  <div class="it-err" id="itErr" role="alert"></div>
  <div class="btn-row"><button class="btn btn-outline" id="itCancel">Cancel</button><button class="btn btn-primary" id="itSave">Save item</button></div>
</div></div>
<div class="modal-wrap" id="bizOrdersModal"><div class="modal-card wide">
  <h3 id="bizOrdersTitle">Customer orders</h3>
  <div id="bizOrdersBody"></div>
  <button class="btn btn-outline" id="bizOrdersClose" style="margin-top:12px">Close</button>
</div></div>`);
let itIdx = -1, itImg = '';
function paintItPhoto() {
  const src = safeMediaSrc(itImg, 'image');
  $('#itPhotoBtn').innerHTML = src ? `<img src="${src}" alt="">` : ic('image');
  $('#itPhotoDel').classList.toggle('hidden', !src);
}
function openItem(i) {
  itIdx = i;
  const p = i >= 0 ? S.products[i] : null;
  $('#itTitle').textContent = p ? 'Edit item' : 'Add item';
  $('#it_t').value = p ? p.t : ''; $('#it_p').value = p ? p.p : ''; $('#it_s').value = p && STOCK[p.s] ? p.s : 'in'; $('#it_d').value = p ? (p.d || '') : '';
  itImg = p ? (p.img || '') : '';
  $('#itErr').textContent = '';
  paintItPhoto();
  showModal('bizItemModal');
}
const pickItemPhoto = () => $('#it_i').click();
$('#itPhotoBtn').onclick = pickItemPhoto;
$('#itPhotoPick').onclick = pickItemPhoto;
$('#itPhotoDel').onclick = () => { itImg = ''; paintItPhoto(); };
$('#it_i').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const url = await openCropper(f, { aspect: 1, outW: 400, outH: 400, circle: false, quality: 0.72, title: 'Crop item photo' });
  if (url) { itImg = url; paintItPhoto(); }
});
$('#itCancel').onclick = () => hideModal('bizItemModal');
$('#itSave').onclick = () => {
  const t = $('#it_t').value.trim(), p = parseFloat($('#it_p').value), s = $('#it_s').value, d = $('#it_d').value.trim().slice(0, 200);
  const err = !t ? 'Enter the item name.' : (isNaN(p) || p < 0) ? 'Enter a valid price.' : '';
  if (err) { $('#itErr').textContent = err; return; }
  const old = itIdx >= 0 ? S.products[itIdx] : null;
  const item = { id: (old && old.id) || pid(), t: t.slice(0, 60), p: Math.round(p * 100) / 100, s: STOCK[s] ? s : 'in', d, img: itImg };
  if (old) S.products[itIdx] = item; else S.products.push(item);
  save(); hideModal('bizItemModal'); re(); toast(old ? 'Item updated' : 'Item added');
};

/* ---------- customer orders & carts (opened from the composer's "+" sheet) ---------- */
const orderLine = m => (Array.isArray(m.items) ? m.items : []).map(i => `${Math.max(1, Math.floor(Number(i.q)) || 1)}× ${i.t}`).join(', ').slice(0, 160);
const ordStatus = o => o.paid ? '<span class="biz-lbl" style="color:var(--success);border-color:var(--success)">Paid</span>' : '<span class="biz-lbl" style="color:#f5a623;border-color:#f5a623">Awaiting payment</span>';
function drawOrders() {
  if (!$('#bizOrdersModal').classList.contains('show')) return;
  const id = cid(), chat = chats[id];
  const incoming = chat ? chat.messages.filter(m => m.kind === 'order' && m.from !== state.me.uid && !S.orders.some(o => o.id === m.orderId)) : [];
  const mine = id ? ordsOf(id).slice().reverse() : [];
  $('#bizOrdersTitle').textContent = id ? 'Orders · ' + nm(id) : 'Customer orders';
  $('#bizOrdersBody').innerHTML =
    (incoming.length ? `<h4 class="biz-sec">New carts from this customer</h4>` + incoming.map(m => `<div class="biz-card"><div class="biz-row"><b>${esc(m.orderId)}</b><span class="biz-lbl" style="color:var(--accent-1);border-color:var(--accent-1)">New</span></div><p class="muted">${esc(orderLine(m))}</p>${m.note ? `<p class="muted">“${esc(m.note)}”</p>` : ''}<div class="biz-row"><b>${esc(m.cur || S.prof.cur)} ${(Number(m.total) || 0).toFixed(2)}</b><button class="biz-b" data-a="oa" data-mid="${esc(m.id)}">${ic('check')}Add to orders</button></div></div>`).join('') : '') +
    (mine.length ? `<h4 class="biz-sec">Orders</h4>` + mine.map(o => `<div class="biz-card"><div class="biz-row"><b>${esc(o.id)}</b>${ordStatus(o)}</div><p class="muted">${esc(o.d)}</p><div class="biz-row"><b>${fmt(o.a)}</b>${o.paid ? '' : `<button class="biz-b" data-a="pd" data-id="${esc(o.id)}">${ic('check')}Mark paid</button>`}</div></div>`).join('') : '') +
    (!incoming.length && !mine.length ? empty('receipt', 'No orders yet', 'Carts this customer sends from your store appear here. Invoices you send are listed too.') : '');
}
function openOrders() { showModal('bizOrdersModal'); drawOrders(); }
$('#bizOrdersClose').onclick = () => hideModal('bizOrdersModal');
window.__bizOrderBtn = m => S.orders.some(o => o.id === m.orderId)
  ? `<div class="ordc-done">${ic('check')}Added to orders</div>`
  : `<button class="biz-b ordc-btn" data-a="oa" data-mid="${esc(m.id)}">${ic('check')}Add to orders</button>`;

/* ---------- Automations: welcome + away messages ---------- */
const AWAY_GAP = 12 * 3600 * 1000;      // an away message goes to the same customer at most once every 12 hours
/* Called by the app when a customer's new message arrives. Replies once per customer (welcome) / once per 12 h (away). */
function onIncoming(chat) {
  if (!uid || !state.me || !chat || chat.isGroup || chat.isNote) return;
  const lm = chat.lastMessage;
  if (!lm || lm.from === state.me.uid || lm.imported) return;
  const peer = otherParticipant(chat);
  if (peer && isBlocked(peer.id)) return;
  const log = own(S.autoLog, chat.id) ? S.autoLog[chat.id] : (S.autoLog[chat.id] = {}), now = Date.now();
  const fresh = !log.w && !(chat.messages || []).some(m => m.from === state.me.uid);          // you have never written to them
  const away = S.auto.a.on && S.auto.a.t.trim() && !isOpen() && now - (log.a || 0) > AWAY_GAP;
  const welcome = S.auto.w.on && S.auto.w.t.trim() && fresh;
  const kind = away ? 'a' : welcome ? 'w' : '';
  if (!kind) return;
  if (fresh) log.w = now;                                                                       // a new customer is greeted once (by the away message when closed)
  log[kind] = now; log.t = now; save();
  sendTextTo(chat.id, (kind === 'a' ? S.auto.a.t : S.auto.w.t).trim()).then(ok => { if (!ok) { delete log[kind]; if (fresh && kind === 'a') delete log.w; save(); } });
}

/* ---------- move old name-based labels / assignments / orders onto chat ids ---------- */
function migrate() {
  let dirty = false; const seen = new Set();
  cust().forEach(c => {
    const n = nm(c.id); if (seen.has(n)) return; seen.add(n);
    if (own(S.cl, n) && !own(S.cl, c.id)) { S.cl[c.id] = S.cl[n]; delete S.cl[n]; dirty = true; }
    if (own(S.assign, n) && !own(S.assign, c.id)) { if (S.assign[n]) S.assign[c.id] = true; delete S.assign[n]; dirty = true; }
    S.orders.forEach(o => { if (!o.c && o.n === n) { o.c = c.id; dirty = true; } });
  });
  return dirty;
}

/* ---------- Firestore: veloUsers/{uid}/businessUsers/{profile|config|crm|orders|catalog/items/*} ---------- */
const bRef = (...p) => doc(db, 'veloUsers', uid, 'businessUsers', ...p);
const pid = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
/* who owns this business — copied from the account so the business documents are self-explanatory in the console */
const owner = () => ({ uid, ownerName: (state.me && state.me.name) || '', ownerEmail: (state.me && state.me.email) || '', ownerPhone: (state.me && state.me.phone) || '', ownerVeloId: (state.me && state.me.veloId) || '' });
async function cloudSave() {
  if (!uid) return;
  try {
    await Promise.all([
      setDoc(bRef('profile'), { ...S.prof, ...owner(), updatedAt: serverTimestamp() }, { merge: true }),
      setDoc(bRef('config'), { labels: S.labels, qr: S.qr, auto: S.auto, autoLog: S.autoLog }),
      setDoc(bRef('crm'), { cl: S.cl, assign: S.assign }),
      setDoc(bRef('orders'), { list: S.orders })
    ]);
    const now = {}; S.products.forEach(p => { if (!p.id) p.id = pid(); now[p.id] = JSON.stringify(p); });
    for (const [id, js] of Object.entries(now)) if (prodSnap[id] !== js) await setDoc(bRef('catalog', 'items', id), JSON.parse(js));
    for (const id of Object.keys(prodSnap)) if (!(id in now)) await deleteDoc(bRef('catalog', 'items', id));
    prodSnap = now;
    /* small public header for the store, so customers can read the catalog without reading your whole business profile */
    setDoc(bRef('catalog'), { name: S.prof.name || '', cat: S.prof.cat || '', cur: S.prof.cur || 'USD', updatedAt: serverTimestamp() }, { merge: true }).catch(() => {});
  } catch (e) { console.error(e); if (!cloudErr) { cloudErr = true; toast('Saved on this device only — sync failed'); } }
}
window.__bizEnter = async () => {
  uid = state.me && state.me.uid; if (!uid) return;
  try { S = mk(JSON.parse(localStorage.getItem('kvb:' + uid) || '{}')); } catch { S = mk(); }
  migrate(); deco(); re();                                 // what is saved on this device shows straight away
  try {
    const switched = state.me.accountType !== 'business';
    if (switched) { await updateDoc(doc(db, 'veloUsers', uid), { accountType: 'business', businessSince: serverTimestamp() }); state.me.accountType = 'business'; }
    const [pr, cf, cr, od, ct] = await Promise.all([getDoc(bRef('profile')), getDoc(bRef('config')), getDoc(bRef('crm')), getDoc(bRef('orders')), getDocs(collection(db, 'veloUsers', uid, 'businessUsers', 'catalog', 'items'))]);
    if (pr.exists()) { const { createdAt, updatedAt, switchedFromNormal, uid: _u, ownerName, ownerEmail, ownerPhone, ownerVeloId, ...p } = pr.data(); Object.assign(S.prof, p); }
    else await setDoc(bRef('profile'), { ...S.prof, ...owner(), createdAt: serverTimestamp(), switchedFromNormal: switched });
    if (cf.exists()) Object.assign(S, cf.data());
    if (cr.exists()) Object.assign(S, cr.data());
    if (od.exists()) S.orders = od.data().list || [];
    S = mk(S);                                             // fill in anything an older saved copy didn't have
    prodSnap = {};
    if (ct.docs.length) { S.products = ct.docs.map(d => ({ id: d.id, ...d.data() })); S.products.forEach(p => { prodSnap[p.id] = JSON.stringify(p); }); }
    migrate();
    cloudSave(); // creates any missing docs (and uploads anything that only exists on this device)
  } catch (e) { console.error(e); if (!cloudErr) { cloudErr = true; toast('Business data could not sync — using this device'); } }
  try { localStorage.setItem('kvb:' + uid, JSON.stringify(S)); } catch {}
  deco(); re();
};
window.__bizLeave = () => { uid = ''; S = mk(); prodSnap = {}; cloudErr = false; view = ''; };

/* Hooks used by the rest of the app */
window.KVB = {
  state: () => S, isOpen, onIncoming,
  onChatsLoaded: () => { if (uid && migrate()) { save(); deco(); re(); } },
  awayText: () => (S.auto.a.on && !isOpen() ? S.auto.a.t : null),
  welcomeText: () => (S.auto.w.on ? S.auto.w.t : null)
};
deco();
})();

/* ===================== VELO 4.0 — links + "Share to Velo" (added by shared/prepare-web.mjs; runs inside app.js) ===================== */
const VELO_LINK_BASE = 'https://ksvelo.vercel.app/veloapp/chat/';
const veloMyLink = () => (state.me && state.me.veloId) ? VELO_LINK_BASE + encodeURIComponent(state.me.veloId) : '';
let veloIncomingBusy = false;

// A Velo link was opened (https://ksvelo.vercel.app/veloapp/chat/<Velo ID>  or  .../chat/g/<group id>)
async function veloOpenLink(path) {
  const m = /^\/veloapp\/chat\/(?:(g)\/)?([^/?#]+)/.exec(String(path || ''));
  if (!m) return;
  let slug = m[2];
  try { slug = decodeURIComponent(slug); } catch (e) { /* keep as is */ }
  slug = slug.trim();
  if (!slug) return;
  if (chats[slug]) { openChat(slug); return; }                                   // a chat or group I am already in
  if (m[1] === 'g') { toast('You are not in this group yet. Ask an admin to add you.'); return; }
  let user = null;
  try { user = await findUserByVeloId(slug); if (!user && slug !== slug.toLowerCase()) user = await findUserByVeloId(slug.toLowerCase()); } catch (e) { console.error(e); }
  if (!user) { toast('This Velo link does not match anyone — or you are offline.'); return; }
  if (user.id === state.me.uid) { toast('That is your own Velo link'); return; }
  await handleFoundUser(user.id);                                                  // opens the chat (creates it the first time)
}

function veloB64ToFile(info) {
  const bin = atob(info.b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], info.name || 'photo', { type: info.mime || 'image/jpeg' });
}

// send what was shared to one chat
async function veloShareTo(chatId, inc) {
  closeVeloSharePicker();
  openChat(chatId);
  const files = inc.files || [];
  let photos = 0, skipped = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!/^image\//i.test(f.mime || '')) { skipped++; continue; }
    try {
      const info = JSON.parse(window.VeloAndroid.incomingFile(i) || 'null');
      if (!info || !info.b64) { skipped++; continue; }
      const dataUrl = await compressImageToDataURL(veloB64ToFile(Object.assign({ name: f.name, mime: f.mime }, info)), 1100, 0.7);
      if (dataUrl.length > 900 * 1024) { skipped++; continue; }
      if (await sendRichMessage({ kind: 'image', imgSrc: dataUrl, text: '' }, '📷 Photo')) photos++;
    } catch (e) { console.error(e); skipped++; }
  }
  const text = [inc.subject && inc.text && !String(inc.text).includes(inc.subject) ? inc.subject : '', inc.text || ''].filter(Boolean).join('\n').trim();
  if (text) await sendRichMessage({ text }, text);                  // the chat is open, so this is a normal text message
  if (skipped) toast(skipped + (skipped === 1 ? ' file' : ' files') + ' could not be sent yet — videos and big files arrive with the storage update.');
  else if (photos || text) toast('Sent');
}

let veloSharePickerEl = null;
function closeVeloSharePicker() { if (veloSharePickerEl) { veloSharePickerEl.remove(); veloSharePickerEl = null; } }
function veloOpenSharePicker(inc) {
  closeVeloSharePicker();
  const files = inc.files || [];
  const what = [];
  const nImg = files.filter(f => /^image\//i.test(f.mime || '')).length;
  if (nImg) what.push(nImg + (nImg === 1 ? ' photo' : ' photos'));
  if (files.length - nImg) what.push((files.length - nImg) + (files.length - nImg === 1 ? ' file' : ' files'));
  if ((inc.text || '').trim()) what.push('text');
  const el = document.createElement('div');
  el.className = 'modal-wrap show vsh-wrap';
  el.innerHTML = '<div class="modal-card vsh-card"><button type="button" class="vsh-x" data-close aria-label="Close">' +
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
    '<div class="vsh-title">Send to…</div><div class="vsh-what">' + escapeHTML(what.join(' + ') || 'Shared item') + '</div>' +
    '<input class="vsh-search" type="search" placeholder="Search chats" autocomplete="off"><div class="vsh-list"></div></div>';
  (document.getElementById('app') || document.body).appendChild(el);
  veloSharePickerEl = el;
  const list = el.querySelector('.vsh-list'), search = el.querySelector('.vsh-search');
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    const rows = Object.values(chats).filter(c => !c.isNote && c.participants && c.participants.length).filter(c => !q || chatDisplayName(c).toLowerCase().includes(q))
      .sort((a, b) => (lastMessage(b)?.ts || 0) - (lastMessage(a)?.ts || 0));
    list.innerHTML = rows.length ? rows.map(c => '<button type="button" class="vsh-row" data-id="' + escapeHTML(c.id) + '"><span class="vsh-av">' + escapeHTML((chatDisplayName(c) || '?').trim().charAt(0).toUpperCase()) + '</span><span class="vsh-nm">' + escapeHTML(chatDisplayName(c)) + '</span><span class="vsh-sub">' + (c.isGroup ? 'Group' : 'Chat') + '</span></button>').join('')
      : '<div class="vsh-empty">No chats yet. Add a contact in Velo first.</div>';
  };
  paint();
  search.addEventListener('input', paint);
  el.addEventListener('click', (e) => {
    if (e.target === el || (e.target.closest && e.target.closest('.vsh-x'))) { closeVeloSharePicker(); return; }
    const row = e.target.closest && e.target.closest('.vsh-row');
    if (row) veloShareTo(row.getAttribute('data-id'), inc).catch((err) => { console.error(err); toast('Could not send.'); });
  });
}

async function veloHandleIncoming() {
  if (veloIncomingBusy || !state.me || !window.VeloAndroid || !window.VeloAndroid.takeIncoming) return;   // signed out: it stays waiting until sign-in
  let raw = '';
  try { raw = window.VeloAndroid.takeIncoming(); } catch (e) { return; }
  if (!raw) return;
  let inc = null;
  try { inc = JSON.parse(raw); } catch (e) { return; }
  veloIncomingBusy = true;
  try {
    if (inc.kind === 'link') await veloOpenLink(inc.path);
    else if (inc.kind === 'share') veloOpenSharePicker(inc);
  } catch (e) { console.error(e); }
  finally { veloIncomingBusy = false; }
}
window.veloIncoming = veloHandleIncoming;
window.veloOpenLink = veloOpenLink;                      // (also lets a pasted/opened link be tested in a browser)

// Settings > "My Velo link": copy and share
document.addEventListener('click', (e) => {
  const row = e.target.closest && e.target.closest('#shareMyLinkRow');
  if (!row) return;
  e.preventDefault();
  const link = veloMyLink();
  if (!link) { toast('Your Velo ID is not ready yet'); return; }
  const copied = () => toast('Your Velo link was copied');
  const fallback = () => { try { const t = document.createElement('textarea'); t.value = link; t.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); copied(); } catch (x) { toast(link); } };
  try { navigator.clipboard.writeText(link).then(copied, fallback); } catch (x) { fallback(); }
  try { if (navigator.share) navigator.share({ title: 'Chat with me on Velo', url: link }).catch(() => {}); } catch (x) { /* the link is already copied */ }
});
/* ===================== end of Velo 4.0 links + share ===================== */
