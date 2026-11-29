// The polling engine: the web equivalent of the Android EtaForegroundService.
// It has no DOM access, and everything it touches is passed in, so the rules
// below can be unit-tested in Node (see web/tests/tracker.test.mjs).
//
// Rules carried over from bugs that shipped in the Android app:
//  1. Only start() begins a new tracking window. resume(), used after a page
//     reload, keeps the original startedAt and stops at once if the window has
//     already passed. Otherwise every reload would renew the window forever.
//  2. Expiry is checked in three places: before every poll, on every
//     early-return path inside poll() (a failed location fix or API call must
//     not skip the check), and by a timer that fires at the exact expiry time.
//  3. The trend baseline (prevEta) is in memory only. A reload or new session
//     starts with no trend, so it never compares against an old destination.

import { evaluate, expiresAt, isClose, isExpired, toMinutes } from './evaluator.js';

export const POLL_INTERVAL_MS = 3 * 60 * 1000;

export class Tracker {
  /**
   * @param {object} deps
   * @param {(args) => Promise<{durationSeconds, staticDurationSeconds, distanceMeters}>} deps.computeRoute
   * @param {() => Promise<{latitude, longitude}>} deps.getPosition
   * @param {() => string|null} deps.getApiKey
   * @param {{save(s), clear()}} deps.store
   * @param {(type: string, payload: object) => void} deps.onEvent
   * @param {() => number} [deps.now]
   * @param {typeof setTimeout} [deps.setTimer]
   * @param {typeof clearTimeout} [deps.clearTimer]
   * @param {number} [deps.pollIntervalMs]
   */
  constructor(deps) {
    this.deps = {
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (t) => clearTimeout(t),
      pollIntervalMs: POLL_INTERVAL_MS,
      ...deps,
    };
    this.session = null;
    this.active = false;
    this.polling = false;
    this.pollTimer = null;
    this.expiryTimer = null;
    this.nextPollAt = null;
    this.prevEta = -1; // in-memory only, see rule 3
    this.history = []; // in-memory only: [{at, eta}]
  }

  /** User pressed Start: a brand-new session and a fresh tracking window. */
  start({ destination, origin, thresholdMinutes, durationMinutes }) {
    this.halt();
    const now = this.deps.now();
    this.session = {
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      destination,
      origin,
      thresholdMinutes,
      durationMinutes,
      startedAt: now,
      pollCount: 0,
      lastEta: -1,
      lastPollAt: null,
      // Saved with the session, so a reload keeps the best ETA and never repeats the heads-up.
      bestEta: -1,
      bestEtaAt: null,
      nearNotified: false,
    };
    this.deps.store.save(this.session);
    this.run({ pollImmediately: true });
  }

  /** Page reloaded with a saved session: continue it without renewing the window. */
  resume(savedSession) {
    this.halt();
    this.session = { ...savedSession };
    if (isExpired(this.session, this.deps.now())) {
      this.stop('expired', 'Tracking window ended while this page was closed.');
      return false;
    }
    const sinceLast = this.session.lastPollAt == null
      ? Infinity
      : this.deps.now() - this.session.lastPollAt;
    this.run({ pollImmediately: sinceLast >= this.deps.pollIntervalMs, delay: this.deps.pollIntervalMs - sinceLast });
    return true;
  }

  run({ pollImmediately, delay = 0 }) {
    this.active = true;
    this.prevEta = -1;
    this.history = [];
    this.scheduleExpiry();
    this.emit('started', { session: this.snapshot() });
    if (pollImmediately) {
      this.tick();
    } else {
      this.schedulePoll(Math.max(0, delay));
    }
  }

  /** Check right now, outside the regular schedule. */
  pollNow() {
    if (!this.active || this.polling) return;
    this.tick();
  }

  /** Called by the UI when the tab becomes visible again (timers may have been throttled). */
  checkIn() {
    if (!this.active) return;
    if (isExpired(this.session, this.deps.now())) {
      this.stop('expired');
    } else if (this.nextPollAt != null && this.deps.now() >= this.nextPollAt && !this.polling) {
      this.tick();
    }
  }

  stop(reason, message) {
    const session = this.session;
    this.halt();
    this.deps.store.clear();
    this.session = null;
    this.emit('stopped', { reason, message, session });
  }

  snapshot() {
    return this.session ? { ...this.session, nextPollAt: this.nextPollAt, expiresAt: expiresAt(this.session) } : null;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  halt() {
    this.active = false;
    if (this.pollTimer != null) this.deps.clearTimer(this.pollTimer);
    if (this.expiryTimer != null) this.deps.clearTimer(this.expiryTimer);
    this.pollTimer = null;
    this.expiryTimer = null;
    this.nextPollAt = null;
  }

  emit(type, payload) {
    this.deps.onEvent(type, payload);
  }

  expired() {
    return isExpired(this.session, this.deps.now());
  }

  /** Guard 3 of rule 2: stop at the exact expiry moment, even mid-interval. */
  scheduleExpiry() {
    const remaining = expiresAt(this.session) - this.deps.now();
    this.expiryTimer = this.deps.setTimer(() => {
      this.expiryTimer = null;
      if (this.active && this.expired()) this.stop('expired');
    }, Math.max(0, remaining) + 1);
  }

  schedulePoll(ms) {
    if (this.pollTimer != null) this.deps.clearTimer(this.pollTimer);
    this.nextPollAt = this.deps.now() + ms;
    this.pollTimer = this.deps.setTimer(() => {
      this.pollTimer = null;
      this.tick();
    }, ms);
    this.emit('scheduled', { nextPollAt: this.nextPollAt });
  }

  async tick() {
    if (!this.active || this.polling) return;
    if (this.pollTimer != null) {
      this.deps.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
    // Guard 1 of rule 2.
    if (this.expired()) {
      this.stop('expired');
      return;
    }
    const sessionId = this.session.id;
    this.polling = true;
    this.nextPollAt = null;
    this.emit('polling', {});
    try {
      await this.poll(sessionId);
    } finally {
      this.polling = false;
    }
    if (this.active && this.session?.id === sessionId) {
      this.schedulePoll(this.deps.pollIntervalMs);
    }
  }

  /** True if the user stopped or restarted while we were awaiting. */
  stale(sessionId) {
    return !this.active || this.session?.id !== sessionId;
  }

  /** Guard 2 of rule 2: every early return goes through here. */
  failSoft(pollCount, message) {
    if (this.expired()) {
      this.stop('expired');
    } else {
      this.emit('status', { kind: 'warning', message: `Check #${pollCount}: ${message} Retrying at the next check.` });
    }
  }

  async poll(sessionId) {
    const s = this.session;
    s.pollCount += 1;
    s.lastPollAt = this.deps.now();
    this.deps.store.save(s);
    const pollCount = s.pollCount;

    const apiKey = this.deps.getApiKey();
    if (!apiKey) {
      this.stop('auth', 'No API key is saved in this browser.');
      return;
    }

    let origin;
    let position = null;
    if (s.origin.type === 'current') {
      try {
        position = await this.deps.getPosition();
      } catch (err) {
        if (this.stale(sessionId)) return;
        this.failSoft(pollCount, err?.message || 'Could not get your location.');
        return;
      }
      if (this.stale(sessionId)) return;
      origin = { latLng: { latitude: position.latitude, longitude: position.longitude } };
    } else {
      origin = s.origin.placeId ? { placeId: s.origin.placeId } : { address: s.origin.label };
    }

    const destination = s.destination.placeId
      ? { placeId: s.destination.placeId }
      : { address: s.destination.label };

    let route;
    try {
      route = await this.deps.computeRoute({ apiKey, origin, destination });
    } catch (err) {
      if (this.stale(sessionId)) return;
      if (err?.kind === 'auth') {
        this.stop('auth', err.message);
        return;
      }
      this.failSoft(pollCount, err?.message || 'Could not fetch the drive time.');
      return;
    }
    if (this.stale(sessionId)) return;

    const now = this.deps.now();
    const etaMinutes = toMinutes(route.durationSeconds);
    const prevEta = this.prevEta;
    this.prevEta = etaMinutes;
    this.history.push({ at: now, eta: etaMinutes });
    s.lastEta = etaMinutes;
    if (!(s.bestEta >= 0) || etaMinutes < s.bestEta) { // also covers sessions saved without it
      s.bestEta = etaMinutes;
      s.bestEtaAt = now;
    }
    this.deps.store.save(s);

    this.emit('poll', {
      pollCount,
      etaMinutes,
      prevEta,
      staticMinutes: route.staticDurationSeconds == null ? null : toMinutes(route.staticDurationSeconds),
      distanceMeters: route.distanceMeters,
      position,
      history: this.history.slice(),
      session: this.snapshot(),
    });

    const result = evaluate({ etaMinutes, thresholdMinutes: s.thresholdMinutes, session: s, now });
    if (result.shouldAlert) {
      this.emit('alert', { etaMinutes, thresholdMinutes: s.thresholdMinutes, session: { ...s } });
      this.stop('alert');
    } else if (result.trackingExpired) {
      this.stop('expired');
    } else if (!s.nearNotified && isClose(etaMinutes, s.thresholdMinutes)) {
      // At most one heads-up per session. Tracking carries on.
      s.nearNotified = true;
      this.deps.store.save(s);
      this.emit('near', { etaMinutes, prevEta, thresholdMinutes: s.thresholdMinutes, at: now, session: this.snapshot() });
    }
  }
}
