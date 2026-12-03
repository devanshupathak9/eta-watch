// UI controller. Connects the DOM to the tracker, the Google client and storage.
// Security note: text from the network or the user only reaches the page
// through textContent and setAttribute, never through innerHTML.

import * as google from './google.js';
import { Tracker } from './tracker.js';
import { keyStore, sessionStore, prefsStore, recentsStore, themeStore, wipeEverything } from './storage.js';
import { trend, projectThresholdCrossing } from './evaluator.js';
import { unlockAudio, startAlarm, stopAlarm, testAlarm, playChime } from './alarm.js';

const $ = (id) => document.getElementById(id);

// ── Small helpers ────────────────────────────────────────────────────────────

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function fmtClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function fmtCountdown(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${s} s`;
}

function fmtDistance(meters) {
  if (meters == null) return null;
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${meters} m`;
}

function metersBetween(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ── Views ────────────────────────────────────────────────────────────────────

const views = { key: $('viewKey'), setup: $('viewSetup'), tracking: $('viewTracking') };

function show(name) {
  for (const [k, v] of Object.entries(views)) v.hidden = k !== name;
  window.scrollTo({ top: 0 });
}

// ── Theme ────────────────────────────────────────────────────────────────────

$('btnTheme').addEventListener('click', () => {
  const root = document.documentElement;
  const current = root.dataset.theme
    ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  root.dataset.theme = current === 'dark' ? 'light' : 'dark';
  themeStore.save(root.dataset.theme);
});

// ── Geolocation ──────────────────────────────────────────────────────────────

let lastFix = null; // { latitude, longitude, at }
let watchId = null;

function locationErrorMessage(err) {
  if (!('geolocation' in navigator)) return 'This browser has no location support. Choose "Another place" instead.';
  switch (err?.code) {
    case 1: return 'Location permission is blocked. Allow it in your browser\'s site settings, or choose "Another place".';
    case 2: return 'Your location is unavailable right now.';
    case 3: return 'Getting your location timed out.';
    default: return 'Could not get your location.';
  }
}

function getPosition({ maxAgeMs = 60_000 } = {}) {
  if (lastFix && Date.now() - lastFix.at < maxAgeMs) {
    return Promise.resolve({ latitude: lastFix.latitude, longitude: lastFix.longitude });
  }
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error(locationErrorMessage(null)));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        lastFix = { latitude: p.coords.latitude, longitude: p.coords.longitude, at: Date.now() };
        resolve({ latitude: lastFix.latitude, longitude: lastFix.longitude });
      },
      (e) => reject(new Error(locationErrorMessage(e))),
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 30_000 },
    );
  });
}

function startWatchingPosition() {
  if (watchId != null || !('geolocation' in navigator)) return;
  watchId = navigator.geolocation.watchPosition(
    (p) => { lastFix = { latitude: p.coords.latitude, longitude: p.coords.longitude, at: Date.now() }; },
    () => {},
    { enableHighAccuracy: true, maximumAge: 30_000 },
  );
}

function stopWatchingPosition() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

// Reverse geocoding costs a request, so only repeat it after moving 250 m or more.
let lastGeocoded = null; // { latitude, longitude, label }

async function describePosition(pos) {
  if (lastGeocoded && metersBetween(lastGeocoded, pos) < 250) return lastGeocoded.label;
  const fallback = `${pos.latitude.toFixed(4)}, ${pos.longitude.toFixed(4)}`;
  const apiKey = keyStore.get();
  const label = apiKey ? await google.reverseGeocode({ apiKey, ...pos }) : null;
  lastGeocoded = { ...pos, label: label ?? fallback };
  return lastGeocoded.label;
}

// ── Autocomplete ─────────────────────────────────────────────────────────────

class PlaceSearch {
  constructor(input, list, onError) {
    this.input = input;
    this.list = list;
    this.onError = onError;
    this.items = [];
    this.active = -1;
    this.selected = null;
    this.seq = 0;
    this.timer = null;
    this.token = crypto.randomUUID();

    input.addEventListener('input', () => {
      this.selected = null;
      clearTimeout(this.timer);
      const q = input.value.trim();
      if (q.length < 3) {
        this.close();
        return;
      }
      this.timer = setTimeout(() => this.search(q), 280);
    });
    input.addEventListener('keydown', (e) => this.onKey(e));
    input.addEventListener('blur', () => setTimeout(() => this.close(), 150));
  }

  async search(q) {
    const apiKey = keyStore.get();
    if (!apiKey) {
      this.renderNoKey();
      return;
    }
    const seq = ++this.seq;
    try {
      const near = lastFix ? { latitude: lastFix.latitude, longitude: lastFix.longitude } : undefined;
      const items = await google.autocomplete({ apiKey, input: q, sessionToken: this.token, near });
      if (seq !== this.seq || document.activeElement !== this.input) return;
      this.render(items);
    } catch (err) {
      if (seq !== this.seq) return;
      this.close();
      this.onError(err.kind === 'auth'
        ? `Destination search failed. Is Places API (New) enabled for your key? Google says: ${err.message}`
        : err.message);
    }
  }

  render(items) {
    this.items = items;
    this.active = -1;
    this.list.replaceChildren(
      ...items.map((item, i) => {
        const li = el('li', { role: 'option', id: `${this.list.id}-${i}`, 'aria-selected': 'false' },
          el('span', { class: 'main', text: item.main }),
          item.secondary ? el('span', { class: 'secondary', text: item.secondary }) : null);
        li.addEventListener('mousedown', (e) => {
          e.preventDefault();
          this.choose(i);
        });
        return li;
      }),
    );
    if (items.length === 0) {
      this.list.append(el('li', { class: 'none', text: 'No matches' }));
    }
    this.list.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
  }

  /** Without a key there's nothing to search with, so offer a shortcut to add one. */
  renderNoKey() {
    this.items = [];
    const li = el('li', { class: 'none cta' },
      el('span', { class: 'main', text: 'Add your API key to search places' }),
      el('span', { class: 'secondary', text: 'Google needs a key to suggest destinations.' }));
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.close();
      openKeyView({ notice: 'Add your key to search places. Your trip details are kept.' });
    });
    this.list.replaceChildren(li);
    this.list.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
  }

  onKey(e) {
    if (this.list.hidden || this.items.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = this.items.length;
      this.active = (this.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      [...this.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === this.active)));
      this.input.setAttribute('aria-activedescendant', `${this.list.id}-${this.active}`);
    } else if (e.key === 'Enter' && this.active >= 0) {
      e.preventDefault();
      this.choose(this.active);
    } else if (e.key === 'Escape') {
      this.close();
    }
  }

  choose(i) {
    const item = this.items[i];
    this.input.value = item.text;
    this.selected = { placeId: item.placeId, label: item.text };
    this.token = crypto.randomUUID(); // a selection ends the autocomplete session
    this.close();
  }

  close() {
    this.list.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  /** The chosen place, or the typed text as a fallback address. */
  value() {
    if (this.selected && this.selected.label === this.input.value) return this.selected;
    const text = this.input.value.trim();
    return text ? { placeId: null, label: text } : null;
  }

  set(place) {
    this.input.value = place?.label ?? '';
    this.selected = place?.placeId ? place : null;
    this.close();
  }
}

// ── API key view ─────────────────────────────────────────────────────────────

const keyInput = $('keyInput');

let startAfterKey = false; // user pressed Start without a key

function maskKey(key) {
  return key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : '••••';
}

function updateKeyStatus() {
  const key = keyStore.get();
  const b = $('keyStatus');
  b.classList.toggle('missing', !key);
  b.classList.toggle('ready', !!key);
  $('keyStatusTitle').textContent = key ? 'API key connected' : 'Add your Google Maps API key';
  $('keyStatusSub').textContent = key
    ? `${maskKey(key)} · ${keyStore.isRemembered() ? 'remembered on this device' : 'kept for this tab only'}`
    : 'Needed before you can start. It stays in your browser.';
  $('keyStatusAction').textContent = key ? 'Change' : 'Add key';
}

function openKeyView({ error, notice } = {}) {
  keyInput.value = keyStore.get() ?? '';
  keyInput.type = 'password';
  $('keyRemember').checked = keyStore.isRemembered();
  $('btnRemoveKey').hidden = !keyStore.get();
  $('keyNotice').hidden = !notice;
  $('keyNotice').textContent = notice ?? '';
  const checks = $('keyChecks');
  checks.hidden = true;
  for (const li of checks.children) {
    li.className = '';
    li.querySelector('small').textContent = '';
  }
  if (error) {
    checks.hidden = false;
    const li = checks.querySelector('[data-api="routes"]');
    li.className = 'bad';
    li.querySelector('small').textContent = error;
  }
  show('key');
  if (!keyInput.value) keyInput.focus();
}

$('btnToggleKey').addEventListener('click', (e) => {
  const reveal = keyInput.type === 'password';
  keyInput.type = reveal ? 'text' : 'password';
  e.currentTarget.setAttribute('aria-pressed', String(reveal));
  e.currentTarget.setAttribute('aria-label', reveal ? 'Hide key' : 'Show key');
});

$('btnKeyBack').addEventListener('click', () => {
  startAfterKey = false;
  openSetupView();
});

$('btnRemoveKey').addEventListener('click', () => {
  if (tracker.active) return;
  keyStore.clear();
  openSetupView({ notice: { kind: 'info', text: 'Your API key was removed from this browser.' } });
});

$('keyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = keyInput.value.trim();
  const checks = $('keyChecks');
  if (!key) {
    keyInput.focus();
    return;
  }
  const btn = $('btnVerifyKey');
  btn.disabled = true;
  btn.textContent = 'Checking with Google…';
  checks.hidden = false;
  for (const li of checks.children) {
    li.className = 'pending';
    li.querySelector('small').textContent = '';
  }

  const result = await google.checkKey(key);

  for (const li of checks.children) {
    const r = result[li.dataset.api];
    const optional = li.dataset.api === 'geocoding';
    li.className = r.ok ? 'ok' : optional ? 'warn' : 'bad';
    li.querySelector('small').textContent = r.ok
      ? 'Working'
      : r.kind === 'network'
        ? 'Could not reach Google. Check your connection.'
        : r.message;
  }
  btn.disabled = false;
  btn.textContent = 'Verify & continue';

  if (result.routes.ok && result.places.ok) {
    keyStore.set(key, $('keyRemember').checked);
    keyInput.value = '';
    keyInput.type = 'password';
    const text = startAfterKey
      ? 'Key saved. Tap "Start tracking" to begin.'
      : 'Key saved. You\'re ready to go.';
    startAfterKey = false;
    setTimeout(() => openSetupView({ notice: { kind: 'success', text } }), result.geocoding.ok ? 700 : 1800);
  }
});

// ── Setup view ───────────────────────────────────────────────────────────────

const setupError = $('setupError');
function showSetupError(msg) {
  setupError.textContent = msg;
  setupError.hidden = !msg;
}

const destSearch = new PlaceSearch($('destInput'), $('destList'), showSetupError);
const originSearch = new PlaceSearch($('originInput'), $('originList'), showSetupError);

function renderRecentList(container, kind, items, search) {
  if (!items.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  container.replaceChildren(
    el('span', { class: 'recents-label', text: 'Recent' }),
    ...items.map((place) => {
      const pick = el('button', { type: 'button', class: 'recent-pick', title: place.label, text: place.label });
      pick.addEventListener('click', () => {
        search.set(place);
        showSetupError('');
      });
      const del = el('button', {
        type: 'button',
        class: 'recent-del',
        'aria-label': `Remove ${place.label}`,
        title: 'Remove',
        text: '×',
      });
      del.addEventListener('click', () => {
        recentsStore.remove(kind, place);
        renderRecents();
      });
      return el('span', { class: 'recent-chip' }, pick, del);
    }),
  );
}

function renderRecents() {
  const recents = recentsStore.load();
  renderRecentList($('originRecents'), 'origins', recents.origins, originSearch);
  renderRecentList($('destRecents'), 'destinations', recents.destinations, destSearch);
}

function originType() {
  return document.querySelector('input[name="originType"]:checked').value;
}

function syncOriginUi() {
  const current = originType() === 'current';
  $('originCurrent').hidden = !current;
  $('originPlaceWrap').hidden = current;
}

for (const r of document.querySelectorAll('input[name="originType"]')) {
  r.addEventListener('change', () => {
    syncOriginUi();
    showSetupError('');
    if (originType() === 'place') $('originInput').focus();
  });
}

async function detectLocation() {
  const text = $('originCurrentText');
  text.textContent = 'Finding you…';
  try {
    const pos = await getPosition({ maxAgeMs: 0 });
    text.textContent = await describePosition(pos);
    text.classList.remove('muted');
    return pos;
  } catch (err) {
    text.textContent = err.message;
    text.classList.add('muted');
    throw err;
  }
}

$('btnLocate').addEventListener('click', () => detectLocation().catch(() => {}));

const thresholdInput = $('thresholdInput');
function nudgeThreshold(d) {
  const v = Number.parseInt(thresholdInput.value, 10) || 0;
  thresholdInput.value = String(Math.min(600, Math.max(1, v + d)));
}
$('btnThreshMinus').addEventListener('click', () => nudgeThreshold(-1));
$('btnThreshPlus').addEventListener('click', () => nudgeThreshold(1));

$('btnTestAlarm').addEventListener('click', () => testAlarm());
$('keyStatus').addEventListener('click', () => openKeyView());
for (const b of document.querySelectorAll('[data-open-key]')) b.addEventListener('click', () => openKeyView());

/** Fill the form with the last-used settings. Only at page load, so a trip
 *  the user is typing survives a detour through the key screen. */
function restorePrefs() {
  const prefs = prefsStore.load();
  if (Number.isFinite(prefs.threshold)) thresholdInput.value = String(prefs.threshold);
  if (prefs.duration) {
    const r = document.querySelector(`input[name="duration"][value="${Number(prefs.duration)}"]`);
    if (r) r.checked = true;
  }
  if (prefs.originType === 'place') {
    document.querySelector('input[name="originType"][value="place"]').checked = true;
  }
}

async function openSetupView({ notice } = {}) {
  updateKeyStatus();
  syncOriginUi();
  renderRecents();
  showSetupError('');
  setNotice(notice);
  show('setup');

  // Fill in the "From" address straight away, but only if the user has
  // already granted location access. Never prompt without a click.
  try {
    const perm = await navigator.permissions?.query({ name: 'geolocation' });
    if (perm?.state === 'granted' && originType() === 'current') detectLocation().catch(() => {});
  } catch { /* Permissions API unsupported */ }
}

function setNotice(notice) {
  let n = document.getElementById('setupNotice');
  if (!notice) {
    n?.remove();
    return;
  }
  if (!n) {
    n = el('div', { id: 'setupNotice', class: 'banner', role: 'status' });
    views.setup.prepend(n);
  }
  n.className = `banner ${notice.kind ?? 'info'}`;
  n.textContent = notice.text;
}

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showSetupError('');

  // Like the Android app: no key, no tracking. Send them to add one and keep
  // the trip they've filled in.
  if (!keyStore.get()) {
    startAfterKey = true;
    openKeyView({ notice: 'Add your Google Maps API key to start tracking. Your trip details are kept.' });
    return;
  }

  // Unlock sound while we still hold the click's user-gesture permission.
  unlockAudio();

  const destination = destSearch.value();
  if (!destination) {
    showSetupError('Choose a destination.');
    $('destInput').focus();
    return;
  }
  const thresholdMinutes = Number.parseInt(thresholdInput.value, 10);
  if (!Number.isFinite(thresholdMinutes) || thresholdMinutes < 1 || thresholdMinutes > 600) {
    showSetupError('Enter a drive time between 1 and 600 minutes.');
    thresholdInput.focus();
    return;
  }
  const durationMinutes = Number(document.querySelector('input[name="duration"]:checked')?.value);

  let origin;
  if (originType() === 'current') {
    const btn = $('btnStart');
    btn.disabled = true;
    btn.textContent = 'Getting your location…';
    try {
      await detectLocation();
      origin = { type: 'current' };
    } catch (err) {
      showSetupError(err.message);
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Start tracking';
    }
  } else {
    const place = originSearch.value();
    if (!place) {
      showSetupError('Choose a starting place.');
      $('originInput').focus();
      return;
    }
    origin = { type: 'place', placeId: place.placeId, label: place.label };
  }

  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }

  prefsStore.save({ threshold: thresholdMinutes, duration: durationMinutes, originType: origin.type });
  recentsStore.add('destinations', destination);
  if (origin.type === 'place') recentsStore.add('origins', { placeId: origin.placeId, label: origin.label });
  renderRecents();
  setNotice(null);
  tracker.start({ destination, origin, thresholdMinutes, durationMinutes });
});

// ── Tracking view ────────────────────────────────────────────────────────────

let uiTimer = null;
let nextPollAt = null;
let expiresAt = null;
let currentSession = null;
let wakeLock = null;

function renderTrend(prevEta, eta) {
  const node = $('tTrend');
  const d = trend(prevEta, eta);
  if (d == null) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  node.className = `trend ${d < 0 ? 'down' : d > 0 ? 'up' : 'flat'}`;
  node.textContent = d < 0 ? `▼ ${-d}` : d > 0 ? `▲ ${d}` : '● same';
  node.setAttribute('aria-label', d < 0 ? `down ${-d} minutes since the last check`
    : d > 0 ? `up ${d} minutes since the last check` : 'unchanged since the last check');
}

function renderSpark(history, threshold) {
  const wrap = $('tSparkWrap');
  const svg = $('tSpark');
  if (history.length < 2) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const W = 300;
  const H = 70;
  const pad = 6;
  const etas = history.map((p) => p.eta);
  const lo = Math.min(...etas, threshold) - 1;
  const hi = Math.max(...etas, threshold) + 1;
  const x = (i) => pad + (i * (W - 2 * pad)) / (history.length - 1);
  const y = (v) => H - pad - ((v - lo) * (H - 2 * pad)) / (hi - lo);
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };
  const line = mk('polyline', {
    class: 'spark-line',
    points: history.map((p, i) => `${x(i)},${y(p.eta)}`).join(' '),
    'vector-effect': 'non-scaling-stroke',
  });
  const thresh = mk('line', {
    class: 'spark-threshold', x1: 0, x2: W, y1: y(threshold), y2: y(threshold),
    'vector-effect': 'non-scaling-stroke',
  });
  const last = history.length - 1;
  const dot = mk('circle', { class: 'spark-dot', cx: x(last), cy: y(history[last].eta), r: 3.5 });
  svg.replaceChildren(thresh, line, dot);

  const proj = projectThresholdCrossing(history, threshold);
  const caption = $('tProjection');
  if (proj && expiresAt && proj <= expiresAt) {
    caption.textContent = `At this rate, it should drop to ${threshold} min around ${fmtClock(proj)}. This is an estimate; the alarm uses live checks.`;
  } else if (proj) {
    caption.textContent = `Falling, but at this rate it may not drop to ${threshold} min before tracking stops.`;
  } else {
    caption.textContent = 'Dashed line: your target.';
  }
}

function renderEta(eta, threshold) {
  $('tEta').textContent = eta >= 0 ? String(eta) : '--';
  const card = $('etaCard');
  card.classList.remove('near', 'far', 'hit');
  if (eta < 0) return;
  card.classList.add(eta <= threshold ? 'hit' : eta - threshold <= 5 ? 'near' : 'far');
  document.title = `${eta} min · ETA Watch`;
}

function setStatus(msg, kind = 'warning') {
  const b = $('tStatus');
  b.hidden = !msg;
  b.className = `banner ${kind}`;
  b.textContent = msg ?? '';
}

function tickUi() {
  const now = Date.now();
  $('tNext').textContent = nextPollAt == null ? 'Checking…' : `in ${fmtCountdown(nextPollAt - now)}`;
  $('tRemaining').textContent = expiresAt ? `${fmtCountdown(expiresAt - now)} (at ${fmtClock(expiresAt)})` : '—';
}

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || !$('wakeLockToggle').checked) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* denied, e.g. low battery */ }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

$('wakeLockToggle').addEventListener('change', (e) => {
  prefsStore.save({ ...prefsStore.load(), wakeLock: e.target.checked });
  if (e.target.checked) acquireWakeLock();
  else releaseWakeLock();
});

$('btnCheckNow').addEventListener('click', () => tracker.pollNow());
$('btnStop').addEventListener('click', () => tracker.stop('user'));

function enterTracking(session, { resumed }) {
  currentSession = session;
  expiresAt = session.expiresAt;
  nextPollAt = session.nextPollAt;
  $('tDest').textContent = session.destination.label;
  $('tThreshold').textContent = String(session.thresholdMinutes);
  $('tPolls').textContent = String(session.pollCount);
  $('tMeta').textContent = '';
  $('tSparkWrap').hidden = true;
  renderEta(session.lastEta, session.thresholdMinutes);
  renderTrend(-1, session.lastEta); // no trend until this page has made two checks
  setStatus(null);
  renderBest(session);
  showNear(null);

  if (session.origin.type === 'current') {
    $('tFrom').textContent = lastGeocoded?.label ?? 'Your current location';
    startWatchingPosition();
  } else {
    $('tFrom').textContent = session.origin.label;
  }

  if ('wakeLock' in navigator) {
    $('wakeLockRow').hidden = false;
    const pref = prefsStore.load().wakeLock;
    $('wakeLockToggle').checked = pref ?? /Mobi|Android/i.test(navigator.userAgent);
    acquireWakeLock();
  }

  // After a reload there's been no user gesture, so the browser keeps audio
  // muted. Say so until the user interacts.
  $('tAudio').hidden = !resumed;
  if (resumed) {
    const unlock = () => {
      unlockAudio();
      $('tAudio').hidden = true;
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
    };
    document.addEventListener('pointerdown', unlock);
    document.addEventListener('keydown', unlock);
  }

  clearInterval(uiTimer);
  uiTimer = setInterval(tickUi, 1000);
  tickUi();
  show('tracking');
}

function leaveTracking() {
  clearInterval(uiTimer);
  uiTimer = null;
  stopWatchingPosition();
  releaseWakeLock();
  currentSession = null;
  nextPollAt = null;
  expiresAt = null;
  document.title = 'ETA Watch';
}

// ── Alert ────────────────────────────────────────────────────────────────────

let titleFlash = null;

function mapsUrl(session) {
  const u = new URL('https://www.google.com/maps/dir/');
  u.searchParams.set('api', '1');
  u.searchParams.set('destination', session.destination.label);
  if (session.destination.placeId) u.searchParams.set('destination_place_id', session.destination.placeId);
  if (session.origin.type === 'place') {
    u.searchParams.set('origin', session.origin.label);
    if (session.origin.placeId) u.searchParams.set('origin_place_id', session.origin.placeId);
  }
  u.searchParams.set('travelmode', 'driving');
  return u.toString();
}

function fireAlert({ etaMinutes, thresholdMinutes, session }) {
  startAlarm(90);
  $('alertBody').textContent =
    `Drive time to ${session.destination.label} is now ${etaMinutes} min, at or under your ${thresholdMinutes} min target.`;
  $('alertMaps').setAttribute('href', mapsUrl(session));
  $('alertOverlay').hidden = false;
  $('btnDismissAlert').focus();

  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification('Time to leave now!', {
        body: `${etaMinutes} min to ${session.destination.label}`,
        tag: 'eta-alert',
        requireInteraction: true,
        icon: 'favicon.svg',
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch { /* some mobile browsers only allow notifications from a service worker */ }
  }

  let on = false;
  clearInterval(titleFlash);
  titleFlash = setInterval(() => {
    on = !on;
    document.title = on ? '🚨 TIME TO LEAVE' : `${etaMinutes} min · ETA Watch`;
  }, 1000);
}

function dismissAlert() {
  stopAlarm();
  clearInterval(titleFlash);
  titleFlash = null;
  document.title = 'ETA Watch';
  $('alertOverlay').hidden = true;
}

$('btnDismissAlert').addEventListener('click', dismissAlert);
$('alertMaps').addEventListener('click', () => stopAlarm());

// ── Heads-ups (quieter than the alarm) ───────────────────────────────────────

function headsUp(title, body) {
  playChime();
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(title, { body, tag: 'eta-heads-up', icon: 'favicon.svg' });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch { /* some mobile browsers only allow notifications from a service worker */ }
  }
}

function renderBest(session) {
  $('tBest').textContent = session.bestEta >= 0 ? `${session.bestEta} min at ${fmtClock(session.bestEtaAt)}` : '—';
}

function showNear(text) {
  $('tNear').textContent = text ?? '';
  $('tNear').hidden = !text;
}

function missedSummary(s) {
  if (!(s?.bestEta >= 0)) return `Tracking stopped: no drive time was received within your time window.`;
  return `Didn't reach ${s.thresholdMinutes} min. Best was ${s.bestEta} min at ${fmtClock(s.bestEtaAt)}; the last check was ${s.lastEta} min.`;
}

// ── Tracker wiring ───────────────────────────────────────────────────────────

const tracker = new Tracker({
  computeRoute: google.computeRoute,
  getPosition: () => getPosition({ maxAgeMs: 120_000 }),
  getApiKey: () => keyStore.get(),
  store: sessionStore,
  onEvent(type, p) {
    switch (type) {
      case 'started':
        enterTracking(p.session, { resumed: p.session.pollCount > 0 });
        break;
      case 'polling':
        nextPollAt = null;
        $('btnCheckNow').disabled = true;
        tickUi();
        break;
      case 'scheduled':
        nextPollAt = p.nextPollAt;
        $('btnCheckNow').disabled = false;
        tickUi();
        break;
      case 'status':
        $('btnCheckNow').disabled = false;
        setStatus(p.message, p.kind);
        break;
      case 'poll': {
        const s = p.session;
        setStatus(null);
        renderEta(p.etaMinutes, s.thresholdMinutes);
        renderTrend(p.prevEta, p.etaMinutes);
        renderSpark(p.history, s.thresholdMinutes);
        $('tPolls').textContent = String(p.pollCount);
        renderBest(s);
        const bits = [];
        if (p.staticMinutes != null) {
          const delay = p.etaMinutes - p.staticMinutes;
          bits.push(delay > 0 ? `+${delay} min from traffic` : 'Traffic is light');
        }
        const dist = fmtDistance(p.distanceMeters);
        if (dist) bits.push(dist);
        bits.push(`checked ${fmtClock(Date.now())}`);
        $('tMeta').textContent = bits.join(' · ');
        if (p.position) {
          describePosition(p.position).then((label) => {
            if (currentSession) $('tFrom').textContent = label;
          });
        }
        break;
      }
      case 'near': {
        const d = trend(p.prevEta, p.etaMinutes);
        const way = d == null || d === 0 ? '' : d < 0 ? ', and falling' : ', and rising';
        const text = `Almost there: ${p.etaMinutes} min at ${fmtClock(p.at)}${way}. Your target is ${p.thresholdMinutes} min.`;
        showNear(`${text} Still watching.`);
        headsUp('Almost there', text);
        break;
      }
      case 'alert':
        fireAlert(p);
        break;
      case 'stopped': {
        const s = p.session;
        leaveTracking();
        if (p.reason === 'auth') {
          openKeyView({ error: p.message || 'Google rejected your API key.' });
          break;
        }
        if (s) destSearch.set(s.destination);
        if (p.reason === 'expired') {
          // p.message is only set when the window ended while the page was closed.
          const summary = missedSummary(s);
          openSetupView({ notice: { kind: 'info', text: p.message ? `${p.message} ${summary}` : summary } });
          if (!p.message) headsUp('Time is up', summary);
        } else if (p.reason === 'alert') {
          openSetupView({ notice: { kind: 'success', text: `Alarm fired at ${fmtClock(Date.now())}. Have a good drive!` } });
        } else {
          openSetupView();
        }
        break;
      }
      default:
    }
  },
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tracker.checkIn(); // hidden tabs throttle timers, so catch up on any overdue check
  if (tracker.active) acquireWakeLock();
});

window.addEventListener('beforeunload', (e) => {
  if (tracker.active) e.preventDefault(); // ask before closing; a reload resumes anyway
});

// ── Privacy dialog ───────────────────────────────────────────────────────────

const dialog = $('privacyDialog');

function renderLog() {
  const rows = google.getRequestLog().reverse().map((r) =>
    el('tr', {},
      el('td', { text: new Date(r.at).toLocaleTimeString() }),
      el('td', { text: r.api }),
      el('td', {}, el('code', { text: r.host })),
      el('td', { class: typeof r.status === 'number' && r.status < 400 ? 'ok' : 'bad', text: `${r.status} · ${r.ms} ms` })));
  $('logBody').replaceChildren(...(rows.length ? rows : [el('tr', { class: 'empty' }, el('td', { colspan: '4', text: 'No requests yet.' }))]));
}

function openPrivacy() {
  const key = keyStore.get();
  $('keyWhere').textContent = !key
    ? 'No API key is saved right now.'
    : keyStore.isRemembered()
      ? 'Your key is in this browser\'s localStorage ("Remember" is on), and stays until you remove it below.'
      : 'Your key is in this tab\'s sessionStorage, and is deleted when you close the tab.';
  renderLog();
  dialog.showModal();
}

$('btnPrivacy').addEventListener('click', openPrivacy);
for (const b of document.querySelectorAll('[data-open-privacy]')) b.addEventListener('click', openPrivacy);

google.onRequestLogged(() => {
  $('footerReqCount').textContent = String(google.getRequestLog().length);
  if (dialog.open) renderLog();
});

$('btnWipe').addEventListener('click', () => {
  if (!confirm('Remove your API key, any active tracking session, recent places and saved settings from this browser?')) return;
  if (tracker.active) tracker.stop('user');
  dismissAlert();
  wipeEverything();
  delete document.documentElement.dataset.theme;
  lastGeocoded = null;
  destSearch.set(null);
  originSearch.set(null);
  dialog.close();
  openSetupView({ notice: { kind: 'success', text: 'Your key, tracking session, recent places and settings were removed from this browser.' } });
});

// ── Boot ─────────────────────────────────────────────────────────────────────

function boot() {
  restorePrefs();
  if (!keyStore.get()) {
    // A session can outlive a tab-scoped key. Without the key it can't continue.
    sessionStore.clear();
    openSetupView();
    return;
  }
  const saved = sessionStore.load();
  if (saved) {
    tracker.resume(saved); // emits 'started', or 'stopped' if the window has passed
    return;
  }
  openSetupView();
}

boot();
