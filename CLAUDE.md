# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**ETA Watch** — a single-module Android app (Kotlin) that polls traffic in the background and fires one push notification the moment the drive time to a destination drops below a user-set threshold. Tracking then stops. No backend: the user supplies their own Google Maps API key, stored in `SharedPreferences`, and every request goes device → Google directly.

## Build & Run

Gradle wrapper 8.13, AGP 8.11.1, Kotlin 2.0.21, Java/JVM target 17, `compileSdk`/`targetSdk 36`, `minSdk 26`. ViewBinding is enabled, but the code uses `findViewById` throughout, so don't assume binding classes exist.

```bash
./gradlew assembleDebug          # build APK
./gradlew installDebug           # build + install on connected device/emulator
./gradlew lint                   # Android Lint
./gradlew clean
```

There is no system JDK on this machine (`java` fails), but Android Studio bundles one. Prefix Gradle commands with `JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"`. The SDK path comes from the gitignored `local.properties` (`sdk.dir=`).

The product was renamed from "ETA Alert" to **ETA Watch**, and the repo from `ETAAlert` to `eta-watch`. Two old identifiers are kept on purpose:
- `applicationId` is still `com.etaalert.app`. Play ties the listing to it, so changing it would publish a separate app.
- The Android SharedPreferences file is still `eta_alert_prefs` (`AppPreferences.PREFS_NAME`). Renaming it would wipe every user's saved API key and session.

Two renames needed migrations: the `EtaWorker` unique work name (WorkManager stores the worker's class name, so the old `eta_heartbeat` job is cancelled) and the web storage keys (`etaalert.*` are moved to `etawatch.*` on load in `web/js/storage.js`). Keep both migrations.

`applicationId` is `com.etaalert.app` (Play requires three segments), but `namespace` and the Kotlin package are `com.etawatch`. Don't "align" them: changing the applicationId makes it a different app on Play.

`targetSdk 36` enforces edge-to-edge with no opt-out. The Activity layout roots use `android:fitsSystemWindows="true"` to keep content off the system bars, so any new Activity layout needs the same.

There are **no test sources** (`app/src/test` / `app/src/androidTest` do not exist), despite `testInstrumentationRunner` being declared. Adding a test requires creating the source set first. `EtaEvaluator` is the only pure-logic class and is the natural first unit-test target — note it reads `System.currentTimeMillis()` internally, so expiry is not injectable as written.

## Architecture

```
MainActivity ──► StatusActivity   (if prefs.isTracking())
             └─► SetupActivity    (otherwise)

SetupActivity ──► EtaForegroundService (ACTION_START) + EtaWorker.schedule()
                                │
                                │ LocalBroadcastManager
                                ▼
                          StatusActivity
```

- `MainActivity` — router only; `finish()`es immediately.
- `SetupActivity` — destination autocomplete, threshold, duration dropdown, permission flow, starts the service. Also hosts `NoFilterArrayAdapter`, an inner `ArrayAdapter` whose `Filter` is a no-op so Places results are shown verbatim instead of being re-filtered client-side.
- `ApiKeyActivity` — key entry; validates with a live NYC-coordinates round trip against the Routes API. `EXTRA_SHOW_BACK` controls the back button.
- `EtaForegroundService` — the engine. Coroutine polling loop on `Dispatchers.Main` scope, 3-minute interval (`POLL_INTERVAL_MS`), 3-hour partial wake lock, two notification channels: `eta_tracking` (LOW, ongoing, silent) and `eta_alert` (HIGH, alarm ringtone + `USAGE_ALARM`, full-screen intent).
- `EtaWorker` — 15-minute `PeriodicWorkRequest`; restarts the service with `ACTION_RESUME` only if `prefs.isTracking()` and the service isn't in `getRunningServices()`.
- `data/` — `AppPreferences` (all persisted state), `DirectionsRepository`, `LocationRepository`, `PlacesRepository`. No DI; every consumer constructs its own instance.
- `domain/EtaEvaluator` — pure; returns `EtaResult(etaMinutes, shouldAlert, trackingExpired)`.

### Things that will bite you

- **The ETA call is the Routes API v2, not the legacy Directions API.** `DirectionsRepository` POSTs to `routes.googleapis.com/directions/v2:computeRoutes` with `X-Goog-Api-Key` / `X-Goog-FieldMask: routes.duration` and `routingPreference: TRAFFIC_AWARE`; it parses a string duration like `"2930s"`. The class name and the docs are historical. Autocomplete and reverse geocoding still use the classic `maps.googleapis.com` REST endpoints, so a working key needs **Routes API + Places API + Geocoding API** enabled.
- **A bad key is detected by `isInvalidApiKeyResponse()`** (in `DirectionsRepository.kt`): HTTP 401/403, or HTTP 400 whose `error.details[].reason` is `API_KEY_INVALID`/`API_KEY_EXPIRED`/`API_KEY_SERVICE_BLOCKED` (what Google returns for a deleted or mistyped key). `DirectionsRepository` then throws `InvalidApiKeyException`, which the service catches to fire an "Invalid API Key" notification and stop tracking. This is the only exception that escapes the repository; every other failure returns `null`.
- **The destination is sent as a free-text address, not coordinates.** `SetupActivity.validateAndSaveInputs()` saves `lat/lng` as `0.0`, and the service calls `getEtaMinutesByName(...)`. `getEtaMinutes(lat, lng, …)` exists but is currently unused, as are `AppPreferences.getDestinationLat/Lng`.
- **ETA trend state is deliberately in-memory only.** `EtaForegroundService.lastPollEta` supplies `EXTRA_PREV_ETA`; it is never persisted, and `StatusActivity` passes `-1` on resume so no stale cross-session trend is shown. Do not "fix" this by moving it into `AppPreferences`: a `KEY_PREV_ETA` pref existed once and was deliberately removed, because it made a new session open showing a trend computed against the *previous* destination.
- **Duration expiry has three independent guards** and all three must keep working: the `isDurationExpired()` check at the top of the polling loop, the same check on each early-return path in `performPoll()` (a failed location fix or API call used to `return` past the evaluator and track forever), and the `scheduleDurationStop()` coroutine that fires mid-interval at the exact expiry moment.
- **Any early `return` you add to `performPoll()` must first check duration expiry** and update the tracking notification, or you reintroduce that bug.
- **`ACTION_START` vs `ACTION_RESUME`.** Only `ACTION_START` (user pressing Start in `SetupActivity`) resets `saveTrackingStartTime`, `savePollCount` and `saveLastEta`. `ACTION_RESUME` — sent by `EtaWorker`, and used for the null-intent `START_STICKY` restart — keeps the original start time, and bails out immediately if the window has already expired. Reviving a session with `ACTION_START` renews the tracking window forever; that bug shipped once.
- The service is `START_STICKY`, so the system can re-create it with a null intent. That path resumes if `prefs.isTracking()` and otherwise calls `stopTracking()` — it must never fall through, or `onCreate()`'s unconditional 3-hour wake lock is held by a service that does nothing. `EtaWorker` is still the primary reviver of a live session, since `onDestroy()` writes `saveTracking(false)`.
- `LocalBroadcastManager` is deprecated but is the established IPC path between service and `StatusActivity`; keep using it rather than mixing in a second mechanism.
- **Location disclosure is a Play policy requirement.** `SetupActivity.showLocationDisclosure()` shows a non-cancellable dialog before the system location prompt and stores acceptance in `AppPreferences`. The permission request must stay behind an affirmative tap. If you change what location data is collected or how it's used, update the dialog text, the privacy policy in `docs/index.html` (served by GitHub Pages), and the Data safety answers in `docs/PLAY_STORE.md`.
- API-key validation logic is duplicated in `ApiKeyActivity.validateApiKey()` and `SetupActivity.validateApiKey()`; change both, or extract it.
- All user-facing text lives in `res/values/strings.xml` — a few strings are still hardcoded in `SetupActivity`/`ApiKeyActivity`; prefer adding a resource.

## Web version (`web/`)

A static, dependency-free port: plain ES modules, no build step, deployed to Vercel with Root Directory `web`. It's open source so users can verify their API key isn't leaked, and that trust model is the main constraint:

- The logo mark (a destination pin whose head is a clock face, with the hand inside a green 12-to-3 o'clock target wedge) is drawn twice, in `app/src/main/res/drawable/ic_launcher_foreground.xml` and `web/favicon.svg`, using the same 108-unit geometry (the pin spans y 24–84, inside the adaptive-icon safe zone). Change both together. The Play PNGs in `docs/store-assets/` are rendered from that geometry (HTML/SVG screenshotted with headless Chrome; there is no SVG rasterizer installed).
- `web/js/google.js` is the **only** file that does network I/O. Any new host must be added to the CSP `connect-src` in **both** `web/index.html` (meta tag) and `web/vercel.json` (header), and to the privacy dialog and `web/README.md`. Never add third-party scripts, fonts, CDNs, analytics or a bundler.
- Put network or user text into the DOM with `textContent`/`setAttribute`, never `innerHTML`.
- `web/js/tracker.js` is a DOM-free port of `EtaForegroundService` with the same regression rules (`start()` vs `resume()` ↔ `ACTION_START` vs `ACTION_RESUME`, the three expiry guards, an in-memory-only trend baseline). Its dependencies are injected. Test with `node --test web/tests/*.test.mjs` (Node 22, no install). Pass the glob, because a directory argument fails.
- Differences from Android: autocomplete uses **Places API (New)** (`places.googleapis.com`), because the classic endpoint has no CORS. The destination is a `placeId`, with free-text `address` as a fallback. A bad key comes back as **HTTP 400 with `reason: API_KEY_INVALID`**, not 403, so `errorFrom()` checks `error.details[].reason`. Android's `isInvalidApiKeyResponse()` mirrors it; keep the two reason lists in sync.
- Web only, not yet on Android: a one-per-session "almost there" heads-up (`closeMargin()` in `evaluator.js`) and an end-of-window summary with the best ETA. `bestEta`, `bestEtaAt` and `nearNotified` are saved with the session so a reload doesn't repeat the heads-up. This is separate from the trend baseline, which stays in memory.
- Screen flow mirrors Android: the page always opens on the setup/main view, even without a key (`MainActivity` → `SetupActivity`). The key view is reached from the key-status button, from Start pressed without a key, or from an `auth` stop. `restorePrefs()` runs only at boot, so a trip being filled in survives a detour through the key view; don't move it into `openSetupView()`.
- Audio can only start after a user gesture: `unlockAudio()` runs in the Start click handler, and a resumed session asks for a tap.
- Run locally with `python3 -m http.server 8000 -d web`. Modules don't load over `file://`.

## Conventions

- Release builds are signed AABs made in Android Studio (see `docs/PLAY_STORE.md`). Bump `versionCode` for every Play upload. Keystores, `keystore.properties`, `*.aab` and `*.apk` are gitignored and must never be committed.
- Kotlin sources live under `app/src/main/kotlin/` (not `java/`), package `com.etawatch`.
- Networking is OkHttp + Gson `JsonParser` with hand-written JSON string bodies; repositories wrap calls in `withContext(Dispatchers.IO)` and swallow exceptions into `null` / `emptyList()`.
- The "things that will bite you" notes above encode past regressions, not style preferences. Each one describes a bug that shipped; treat them as constraints when changing polling, duration, or trend logic.
