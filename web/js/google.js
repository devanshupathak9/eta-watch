// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY FILE THAT TALKS TO THE NETWORK.
//
// If you are auditing this app, this is the file to read. Every request goes
// from your browser straight to one of the three Google hosts below, with
// your API key, and nowhere else. There is no backend, analytics or telemetry.
//
// This is enforced, not just promised: the Content-Security-Policy in
// index.html and vercel.json sets `connect-src` to exactly these hosts, so the
// browser itself refuses any fetch to anywhere else — including from a
// modified copy of this file.
// ─────────────────────────────────────────────────────────────────────────────

export const ENDPOINTS = Object.freeze({
  routes: 'https://routes.googleapis.com/directions/v2:computeRoutes',
  autocomplete: 'https://places.googleapis.com/v1/places:autocomplete',
  geocode: 'https://maps.googleapis.com/maps/api/geocode/json',
});

const TIMEOUT_MS = 15_000;

export class ApiError extends Error {
  /** @param {'auth'|'quota'|'no_route'|'network'|'unknown'} kind */
  constructor(kind, message, httpStatus = null) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

// ── Request log ──────────────────────────────────────────────────────────────
// Each entry records which API, which host and path, the status and timing.
// It deliberately never records the key, query string, headers or body.

const requestLog = [];
const logListeners = new Set();

export function getRequestLog() {
  return requestLog.slice();
}

export function onRequestLogged(fn) {
  logListeners.add(fn);
  return () => logListeners.delete(fn);
}

async function request(api, url, init) {
  const { host, pathname } = new URL(url);
  const entry = { at: Date.now(), api, host, path: pathname, status: null, ms: 0 };
  const started = performance.now();
  try {
    const res = await fetch(url, {
      ...init,
      credentials: 'omit', // never send cookies
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    entry.status = res.status;
    return res;
  } catch (err) {
    entry.status = 'failed';
    throw new ApiError('network', 'Network error — check your connection.');
  } finally {
    entry.ms = Math.round(performance.now() - started);
    requestLog.push(entry);
    if (requestLog.length > 200) requestLog.shift();
    for (const fn of logListeners) fn(entry);
  }
}

// A malformed or deleted key comes back as HTTP 400 (not 403) with one of these
// reasons in error.details, so the status code alone isn't enough.
const KEY_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_EXPIRED', 'API_KEY_SERVICE_BLOCKED']);

async function errorFrom(res, fallback) {
  let message = fallback;
  let keyProblem = false;
  try {
    const body = await res.json();
    message = body?.error?.message || body?.error_message || message;
    keyProblem = (body?.error?.details ?? []).some((d) => KEY_REASONS.has(d?.reason));
  } catch { /* non-JSON error body */ }
  if (res.status === 401 || res.status === 403 || keyProblem) return new ApiError('auth', message, res.status);
  if (res.status === 429) return new ApiError('quota', message, res.status);
  return new ApiError('unknown', message, res.status);
}

function postJson(api, url, apiKey, body, fieldMask) {
  const headers = { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey };
  if (fieldMask) headers['X-Goog-FieldMask'] = fieldMask;
  return request(api, url, { method: 'POST', headers, body: JSON.stringify(body) });
}

// ── Routes API ───────────────────────────────────────────────────────────────

/**
 * A place is one of: { latLng: {latitude, longitude} } | { placeId } | { address }.
 * Maps it to a Routes API Waypoint.
 */
function waypoint(place) {
  if (place.latLng) return { location: { latLng: place.latLng } };
  if (place.placeId) return { placeId: place.placeId };
  return { address: place.address };
}

function parseSeconds(duration) {
  if (typeof duration !== 'string' || !duration.endsWith('s')) return null;
  const s = Number.parseFloat(duration.slice(0, -1));
  return Number.isFinite(s) ? s : null;
}

/**
 * Traffic-aware drive time. Returns { durationSeconds, staticDurationSeconds,
 * distanceMeters }. staticDuration is the same route without live traffic,
 * which lets the UI show how much delay traffic adds.
 */
export async function computeRoute({ apiKey, origin, destination }) {
  const res = await postJson(
    'Routes',
    ENDPOINTS.routes,
    apiKey,
    {
      origin: waypoint(origin),
      destination: waypoint(destination),
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
    },
    'routes.duration,routes.staticDuration,routes.distanceMeters',
  );
  if (!res.ok) throw await errorFrom(res, `Routes API returned HTTP ${res.status}.`);
  const route = (await res.json())?.routes?.[0];
  const durationSeconds = parseSeconds(route?.duration);
  if (!route || durationSeconds == null) {
    throw new ApiError('no_route', 'Google found no driving route between these places.');
  }
  return {
    durationSeconds,
    staticDurationSeconds: parseSeconds(route.staticDuration),
    distanceMeters: route.distanceMeters ?? null,
  };
}

// ── Places API (New) ─────────────────────────────────────────────────────────
// The classic Places autocomplete endpoint the Android app uses does not allow
// browser (CORS) requests, so the web version uses Places API (New).

export async function autocomplete({ apiKey, input, sessionToken, near }) {
  const body = { input, sessionToken };
  if (near) {
    body.locationBias = { circle: { center: near, radius: 50_000 } };
  }
  const res = await postJson('Places', ENDPOINTS.autocomplete, apiKey, body);
  if (!res.ok) throw await errorFrom(res, `Places API returned HTTP ${res.status}.`);
  const json = await res.json();
  return (json.suggestions ?? [])
    .map((s) => s.placePrediction)
    .filter(Boolean)
    .map((p) => ({
      placeId: p.placeId,
      text: p.text?.text ?? '',
      main: p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
      secondary: p.structuredFormat?.secondaryText?.text ?? '',
    }))
    .filter((p) => p.placeId && p.text);
}

// ── Geocoding API ────────────────────────────────────────────────────────────
// Optional: only turns your coordinates into a readable "From" address.
// This one is a GET, so the key goes in the query string (Google's format).
// The request log records the path only, never the query.

export async function reverseGeocode({ apiKey, latitude, longitude }) {
  try {
    const url = new URL(ENDPOINTS.geocode);
    url.searchParams.set('latlng', `${latitude},${longitude}`);
    url.searchParams.set('key', apiKey);
    const res = await request('Geocoding', url.toString(), { method: 'GET' });
    if (!res.ok) return null;
    const json = await res.json();
    if (json.status !== 'OK') return null;
    return json.results?.[0]?.formatted_address ?? null;
  } catch {
    return null;
  }
}

// ── Key check ────────────────────────────────────────────────────────────────
// Makes one real request to each API so the user sees which ones work.
// Same NYC round trip the Android app uses.

export async function checkKey(apiKey) {
  const routes = computeRoute({
    apiKey,
    origin: { latLng: { latitude: 40.7128, longitude: -74.006 } },
    destination: { latLng: { latitude: 40.7306, longitude: -73.9352 } },
  }).then(() => ({ ok: true }), (e) => ({ ok: false, kind: e.kind, message: e.message }));

  const places = autocomplete({ apiKey, input: 'Times Square', sessionToken: crypto.randomUUID() })
    .then(() => ({ ok: true }), (e) => ({ ok: false, kind: e.kind, message: e.message }));

  const geocoding = (async () => {
    try {
      const url = new URL(ENDPOINTS.geocode);
      url.searchParams.set('latlng', '40.7128,-74.006');
      url.searchParams.set('key', apiKey);
      const res = await request('Geocoding', url.toString(), { method: 'GET' });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status === 'OK') return { ok: true };
      return { ok: false, kind: 'auth', message: json.error_message || json.status || `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, kind: e.kind ?? 'network', message: e.message };
    }
  })();

  const [r, p, g] = await Promise.all([routes, places, geocoding]);
  return { routes: r, places: p, geocoding: g };
}
