# ETA Watch — Web

A browser version of the ETA Watch Android app. Choose a destination and a target drive time, and the page checks live traffic every 3 minutes. It sounds **one alarm** the moment the drive time drops to your target or below, then stops.

It is a static site: HTML, CSS and plain JavaScript modules. There's no build step, no npm dependencies, no backend and no third-party scripts. The files in this folder are exactly what your browser runs.

---

## Your API key: what happens to it, and how to check

You bring your own Google Maps API key. This is everything the page does with it:

| | |
|---|---|
| **Where it's stored** | In your browser only. `sessionStorage` (deleted when the tab closes) by default, or `localStorage` if you tick *Remember on this device*. |
| **Where it's sent** | Only to Google: `routes.googleapis.com`, `places.googleapis.com` and `maps.googleapis.com`, directly from your browser. |
| **What else is sent** | Nothing. No analytics, cookies, fonts, CDNs or telemetry. The host never sees your key, location or destination. |

You don't have to take that on trust:

1. **The browser enforces it.** The page ships a Content-Security-Policy, both as a `<meta>` tag in [`index.html`](index.html) and as an HTTP header in [`vercel.json`](vercel.json). Its `connect-src` allows only the three Google hosts, and `script-src 'self'` blocks scripts from anywhere else. A request to any other address is refused before it leaves the browser.
2. **All network code is in one file.** [`js/google.js`](js/google.js) is the only file that calls `fetch`. Check with:
   ```bash
   grep -rnE "fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\(" web/js
   ```
3. **The page shows its own requests.** *Privacy* → *Every request this page has made* lists each call with its time, API, host and status. The log never contains your key.
4. **Watch DevTools.** Open the Network tab and use the app. You'll see requests only to the hosts above.
5. **Check the live site against the code.** Your browser's *View source* and DevTools Sources panel show the deployed files. Compare them with this folder.

### Lock your key down

In Google Cloud console → **Credentials** → your key:

- **Application restrictions → Websites:** add the site you use, e.g. `https://your-app.vercel.app/*`. A copied key then won't work on any other site.
- **API restrictions:** allow only Routes API, Places API (New) and Geocoding API.
- **Billing → Budgets & alerts:** set a small monthly budget alert.

A website-restricted key won't work in the Android app, and an Android key needs *Application restrictions: None*, so use a separate key for each.

---

## Setting up a key

1. Create a project at [console.cloud.google.com](https://console.cloud.google.com/projectcreate) and attach billing (required even for the free tier).
2. Enable these APIs:

   | API | Used for | |
   |---|---|---|
   | **Routes API** | traffic-aware drive time | required |
   | **Places API (New)** | destination search | required |
   | **Geocoding API** | showing your "From" address | optional |

   > **Different from the Android app:** the web version needs **Places API (New)**. Google's classic Places autocomplete endpoint doesn't allow browser (CORS) requests.

3. Create an API key, restrict it as described above, and paste it into the page. *Verify* makes one real request to each API and shows which ones work.

Costs: one check is one Routes request (plus a Geocoding request when you've moved 250 m or more), so about 20 per hour of tracking. That's well inside Google's free monthly allowance for personal use, but check [current pricing](https://developers.google.com/maps/billing-and-pricing/pricing).

---

## How it works

```
index.html ── js/app.js        UI: views, autocomplete, alarm overlay, privacy log
                 ├── js/tracker.js    polling engine (no DOM, unit-tested)
                 ├── js/evaluator.js  pure rules: threshold, expiry, trend, projection
                 ├── js/google.js     ← the only network code
                 ├── js/storage.js    storage code
                 ├── js/theme.js      reads the saved light/dark choice before first paint
                 └── js/alarm.js      Web Audio alarm (synthesised, no audio files)
```

- Checks every **3 minutes**, and immediately on Start.
- Alarm at **ETA ≤ threshold**: a looping synthesised tone, vibration on phones, a system notification if allowed, a full-screen red overlay, a flashing tab title, and a one-tap *Open directions in Google Maps* link.
- **Near misses.** The first time the ETA is above the target but within 10% of it (clamped to 2–5 minutes), one soft chime and an *Almost there* message; tracking continues. When the window ends without a hit, a chime and a summary with the best ETA, its time and the last check. A reload never repeats the heads-up.
- **Time-boxed.** Tracking stops when the window you picked ends, even if checks are failing.
- **Reload-safe.** The session is saved, so a reload continues it with the *original* end time. A reload never extends the window.
- **Smart extras:** traffic delay compared with free-flow time, a drive-time chart for the session, an estimated time when you'll hit your target, a "Check now" button, a screen wake lock, and a "From" field that can be any address, not just your current location.

### Limits of a web page

- **Keep the tab open.** Pages can't run in the background like the Android foreground service. Desktop browsers keep running checks in background tabs, but may delay them by up to about a minute. Mobile browsers pause hidden tabs, so on a phone keep the screen on with the page showing. *Keep screen awake* helps.
- **Sound needs a tap.** Browsers block audio until you interact with the page. Pressing *Start* counts. After a reload, the page asks you to tap once.
- **Test it first.** *Test alarm sound* on the setup screen checks your volume.

---

## Run locally

ES modules need to be served over HTTP, not `file://`. Geolocation also requires `localhost` or HTTPS.

```bash
python3 -m http.server 8000 -d web     # then open http://localhost:8000
# or: npx serve web
```

If your key is restricted to your production site, add `http://localhost:8000/*` to its allowed websites while developing.

## Tests

The tracking rules are unit-tested with Node's built-in test runner. There are no dependencies to install:

```bash
node --test web/tests/*.test.mjs
```

## Deploy on Vercel

1. Import the GitHub repo in Vercel.
2. Set **Root Directory** to `web`.
3. Set **Framework Preset** to *Other*. Leave build and install commands empty.
4. Deploy. `vercel.json` applies the security headers. `.vercelignore` keeps `tests/` off the site.

Don't enable Vercel Web Analytics or Speed Insights. They inject a script, which would contradict the "nothing but Google" promise, and the CSP blocks it anyway.

## Contributing

Keep the trust model intact:

- Network calls go in `js/google.js` only. A new host must be added to the CSP in **both** `index.html` and `vercel.json`, and listed in the privacy dialog and this README.
- No third-party scripts, styles, fonts or CDNs, and no build step.
- Put text from the network or the user into the DOM with `textContent`, never `innerHTML`.
- The tracking rules (see the header comment in `js/tracker.js`) encode bugs that shipped in the Android app. Keep the tests passing.
