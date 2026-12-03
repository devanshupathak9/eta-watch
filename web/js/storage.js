// Everything this app persists, in one place. All of it stays in this browser.
//
//   etawatch.apiKey   your key: sessionStorage (cleared when the tab closes) by
//                     default, or localStorage if you tick "Remember".
//   etawatch.session  the active tracking session, so a reload resumes it.
//   etawatch.prefs    last-used threshold and duration.
//   etawatch.recents  recent source ("Another place") and destination searches.
//   etawatch.theme    light or dark, once chosen (theme.js reads it at load).

const API_KEY = 'etawatch.apiKey';
const SESSION = 'etawatch.session';
const PREFS = 'etawatch.prefs';
const RECENTS = 'etawatch.recents';
const THEME = 'etawatch.theme';

export const MAX_RECENT_PLACES = 5;

function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback; // storage disabled (private mode, blocked cookies, quota)
  }
}

// The app was called ETA Alert and used `etaalert.*` keys. Move anything saved
// under the old names once, so a returning user keeps their key and session.
// Nothing is ever written under the old names again.
const LEGACY_PREFIX = 'etaalert.';
for (const store of ['localStorage', 'sessionStorage']) {
  safe(() => {
    const s = globalThis[store];
    for (const name of [API_KEY, SESSION, PREFS]) {
      const old = LEGACY_PREFIX + name.slice(name.indexOf('.') + 1);
      const value = s.getItem(old);
      if (value !== null) {
        if (s.getItem(name) === null) s.setItem(name, value);
        s.removeItem(old);
      }
    }
  });
}

export const keyStore = {
  get() {
    return safe(() => localStorage.getItem(API_KEY) ?? sessionStorage.getItem(API_KEY));
  },
  isRemembered() {
    return safe(() => localStorage.getItem(API_KEY) !== null, false);
  },
  set(key, remember) {
    this.clear();
    safe(() => (remember ? localStorage : sessionStorage).setItem(API_KEY, key));
  },
  clear() {
    safe(() => localStorage.removeItem(API_KEY));
    safe(() => sessionStorage.removeItem(API_KEY));
  },
};

function isValidSession(s) {
  return (
    s &&
    typeof s.id === 'string' &&
    typeof s.startedAt === 'number' &&
    Number.isFinite(s.thresholdMinutes) &&
    Number.isFinite(s.durationMinutes) &&
    s.destination && typeof s.destination.label === 'string' &&
    s.origin && (s.origin.type === 'current' || s.origin.type === 'place')
  );
}

export const sessionStore = {
  load() {
    const s = safe(() => JSON.parse(localStorage.getItem(SESSION)));
    if (s && isValidSession(s)) return s;
    if (s) this.clear();
    return null;
  },
  save(session) {
    safe(() => localStorage.setItem(SESSION, JSON.stringify(session)));
  },
  clear() {
    safe(() => localStorage.removeItem(SESSION));
  },
};

export const prefsStore = {
  load() {
    return safe(() => JSON.parse(localStorage.getItem(PREFS)), null) ?? {};
  },
  save(prefs) {
    safe(() => localStorage.setItem(PREFS, JSON.stringify(prefs)));
  },
};

export function normalizePlace(place) {
  if (!place || typeof place.label !== 'string') return null;
  const label = place.label.trim();
  if (!label) return null;
  const placeId = typeof place.placeId === 'string' && place.placeId.trim() ? place.placeId.trim() : null;
  return { placeId, label };
}

function samePlace(a, b) {
  if (a.placeId && b.placeId) return a.placeId === b.placeId;
  return a.label.toLowerCase() === b.label.toLowerCase();
}

export function upsertRecentPlace(list, place, limit = MAX_RECENT_PLACES) {
  const clean = normalizePlace(place);
  if (!clean) return list.slice(0, limit);
  return [clean, ...list.filter((item) => !samePlace(item, clean))].slice(0, limit);
}

export function removeRecentPlace(list, place) {
  const clean = normalizePlace(place);
  if (!clean) return list.slice();
  return list.filter((item) => !samePlace(item, clean));
}

function sanitizeRecents(raw) {
  const cleanList = (arr) => (Array.isArray(arr) ? arr.map(normalizePlace).filter(Boolean).slice(0, MAX_RECENT_PLACES) : []);
  return {
    origins: cleanList(raw?.origins),
    destinations: cleanList(raw?.destinations),
  };
}

export const recentsStore = {
  load() {
    const raw = safe(() => JSON.parse(localStorage.getItem(RECENTS)), null);
    return sanitizeRecents(raw);
  },
  add(kind, place) {
    const data = this.load();
    if (kind !== 'origins' && kind !== 'destinations') return [];
    data[kind] = upsertRecentPlace(data[kind], place);
    safe(() => localStorage.setItem(RECENTS, JSON.stringify(data)));
    return data[kind];
  },
  remove(kind, place) {
    const data = this.load();
    if (kind !== 'origins' && kind !== 'destinations') return [];
    data[kind] = removeRecentPlace(data[kind], place);
    safe(() => localStorage.setItem(RECENTS, JSON.stringify(data)));
    return data[kind];
  },
  clear() {
    safe(() => localStorage.removeItem(RECENTS));
  },
};

export const themeStore = {
  save(theme) {
    safe(() => localStorage.setItem(THEME, theme));
  },
  clear() {
    safe(() => localStorage.removeItem(THEME));
  },
};

export function wipeEverything() {
  themeStore.clear();
  keyStore.clear();
  sessionStore.clear();
  recentsStore.clear();
  safe(() => localStorage.removeItem(PREFS));
}
