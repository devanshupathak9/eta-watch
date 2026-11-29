// Everything this app persists, in one place. All of it stays in this browser.
//
//   etawatch.apiKey   your key: sessionStorage (cleared when the tab closes) by
//                     default, or localStorage if you tick "Remember".
//   etawatch.session  the active tracking session, so a reload resumes it.
//   etawatch.prefs    last-used threshold and duration.
//   etawatch.theme    light or dark, once chosen (theme.js reads it at load).

const API_KEY = 'etawatch.apiKey';
const SESSION = 'etawatch.session';
const PREFS = 'etawatch.prefs';
const THEME = 'etawatch.theme';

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
  safe(() => localStorage.removeItem(PREFS));
}
