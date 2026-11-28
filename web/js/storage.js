// Everything this app persists, in one place. All of it stays in this browser.
//
//   etaalert.apiKey   your key: sessionStorage (cleared when the tab closes) by
//                     default, or localStorage if you tick "Remember".
//   etaalert.session  the active tracking session, so a reload resumes it.
//   etaalert.prefs    last-used threshold and duration.

const API_KEY = 'etaalert.apiKey';
const SESSION = 'etaalert.session';
const PREFS = 'etaalert.prefs';

function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback; // storage disabled (private mode, blocked cookies, quota)
  }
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

export function wipeEverything() {
  keyStore.clear();
  sessionStore.clear();
  safe(() => localStorage.removeItem(PREFS));
}
