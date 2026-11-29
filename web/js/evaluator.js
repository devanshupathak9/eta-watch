// Pure logic: no DOM, no network, no storage. Mirrors the Android app's
// domain/EtaEvaluator.kt so both versions alert on exactly the same rule.

/** Whole minutes, rounding 30 s and up upward, exactly like the Android app. */
export function toMinutes(seconds) {
  return Math.round(seconds / 60);
}

export function expiresAt(session) {
  return session.startedAt + session.durationMinutes * 60_000;
}

export function isExpired(session, now) {
  return now > expiresAt(session);
}

export function evaluate({ etaMinutes, thresholdMinutes, session, now }) {
  return {
    etaMinutes,
    shouldAlert: etaMinutes <= thresholdMinutes,
    trackingExpired: isExpired(session, now),
  };
}

/** How far above the target still counts as "almost there": 10%, kept within 2 to 5 minutes. */
export function closeMargin(thresholdMinutes) {
  return Math.min(5, Math.max(2, Math.round(thresholdMinutes * 0.1)));
}

/** Above the target (so no alarm) but near enough to be worth a heads-up. */
export function isClose(etaMinutes, thresholdMinutes) {
  return etaMinutes > thresholdMinutes && etaMinutes <= thresholdMinutes + closeMargin(thresholdMinutes);
}

/** Change since the previous poll of this page's session, or null if there isn't one. */
export function trend(prevEta, eta) {
  if (prevEta == null || prevEta < 0) return null;
  return eta - prevEta;
}

/**
 * Least-squares fit over the last few polls; returns the epoch ms at which the
 * ETA is projected to reach the threshold, or null when it isn't falling.
 * An estimate for display only: the alert itself never depends on it.
 */
export function projectThresholdCrossing(history, thresholdMinutes) {
  const pts = history.slice(-5);
  if (pts.length < 3) return null;
  const n = pts.length;
  const mx = pts.reduce((s, p) => s + p.at, 0) / n;
  const my = pts.reduce((s, p) => s + p.eta, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.at - mx) * (p.eta - my);
    den += (p.at - mx) ** 2;
  }
  if (den === 0) return null;
  const slope = num / den; // minutes of ETA per ms
  if (slope >= 0) return null;
  const last = pts[n - 1];
  if (last.eta <= thresholdMinutes) return null;
  return last.at + (thresholdMinutes - last.eta) / slope;
}
