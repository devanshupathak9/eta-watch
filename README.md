# ETA Watch

**[Try the web app → eta-watch.vercel.app](https://eta-watch.vercel.app)**

**Know exactly when to leave.** Choose a destination and the drive time you're waiting for. ETA Watch checks live traffic every 3 minutes and alerts you **once**, the moment the drive drops to your target.

![ETA Watch](docs/store-assets/play_feature_1024x500.png)

Stop refreshing Google Maps to see whether the traffic has cleared. Leave work when the commute is 25 minutes instead of 45, or head to the airport once the highway opens up.

| | **Android app** | **Web app** |
|---|---|---|
| Where | Google Play ([store listing notes](docs/PLAY_STORE.md)) | Any modern browser, hosted on Vercel ([`web/`](web/)) |
| Runs in the background | Yes: a foreground service, revived by WorkManager | Only while the tab is open |
| Alert | Alarm-style notification, vibration, full-screen intent | Synthesised alarm sound, vibration, system notification, full-screen overlay |
| Code | Kotlin, in [`app/`](app/) | Plain HTML, CSS and JS with no build step, in [`web/`](web/) |

---

## Why it's different

- **One alert, then it stops.** You get a single alarm when it's time to go, not a stream of notifications. The web app adds at most one quiet heads-up if the drive time only gets close.
- **Time-boxed.** You pick how long to watch, from 15 minutes to 2 hours, and it shuts itself off when the time is up.
- **Your key, your data.** There's no backend, no account, no analytics and no ads. You bring your own Google Maps API key, and every request goes straight from your device to Google.
- **Open source, so you can check.** The web app's Content-Security-Policy only lets the browser talk to Google's hosts, and the page lists every request it has made. [How to verify it yourself →](web/README.md#your-api-key-what-happens-to-it-and-how-to-check)
- **Smart extras:** whether the drive time is rising or falling, the traffic delay compared with free-flow time, and, on the web, a drive-time chart and an estimate of when you'll hit your target.

## How it works

1. Enter a destination, a target drive time (e.g. "alert me under 18 min"), and how long to watch.
2. ETA Watch asks Google's Routes API for the live, traffic-aware drive time from where you are. It checks right away, then every **3 minutes**.
3. When the drive time is at or below your target, it alerts you and stops.
4. If the watch window ends first, tracking stops. The Android app stops quietly.

**Near misses (web app).** If the drive time never reaches your target but comes close, you still hear about it:

- **Almost there:** one soft chime the first time the drive time is within 10% of your target (at least 2 and at most 5 minutes). Tracking continues.
- **Time is up:** a chime and a summary with the best drive time seen, when it happened and the last check.
- **Best so far** is shown on the tracking screen.

---

## Getting a Google Maps API key

Both apps need your own key. It takes about ten minutes, and personal use normally stays within Google's free monthly allowance.

1. **Create a project** at [console.cloud.google.com](https://console.cloud.google.com/projectcreate). Name it anything, e.g. "ETA Watch".
2. **Attach billing** under **Billing**. Google requires it even for free-tier use, and the APIs return errors until it's set up.
3. **Enable the APIs** under **APIs & Services → Library**:

   | API | Android app | Web app |
   |---|---|---|
   | **Routes API**: live drive time | required | required |
   | **Places API** (classic): destination search | required | — |
   | **Places API (New)**: destination search | — | required |
   | **Geocoding API**: shows your "From" address | required | optional |

   The web app needs **Places API (New)**, because the classic autocomplete endpoint doesn't allow browser requests. If you use both apps, enable both Places APIs.

4. **Create the key** under **APIs & Services → Credentials → Create Credentials → API key**. It starts with `AIza`.
5. **Restrict it.** Under **API restrictions**, allow only the APIs above.
   - **Android:** leave *Application restrictions* set to **None**. An Android-app restriction needs a stable signing fingerprint, and requests from builds without one get rejected.
   - **Web:** set *Application restrictions → Websites* to your site, e.g. `https://your-app.vercel.app/*`. A copied key then won't work anywhere else.
   - Use a **separate key for each**, and add a budget alert under **Billing → Budgets & alerts**.
6. **Paste it in.**
   - **Android:** *Add / Update API Key*, then verify.
   - **Web:** the key button on the main page, then *Verify*.

   Both make a real test request, so a green result means the key works. If you get an error, the cause is almost always step 2 or step 3.

Cost: each check is one Routes request, so about 20 requests per hour of watching. See [current pricing](https://developers.google.com/maps/billing-and-pricing/pricing).

---

## Android app

**Requirements:** Android 8.0 (API 26) or newer, plus location and notification permissions.

```bash
./gradlew assembleDebug     # build the APK
./gradlew installDebug      # build and install on a connected device
```

Or open the project in Android Studio and press Run.

**How it runs:** a foreground service holds a wake lock and checks traffic every 3 minutes. A WorkManager heartbeat restarts it if an aggressive battery manager kills it. The location you're checking from is detected automatically and turned into a readable address.

**Stack:** Kotlin, Foreground Service + WorkManager, FusedLocationProvider, Google Routes / Places / Geocoding APIs, OkHttp + Gson, SharedPreferences, minSdk 26.

Privacy policy: [devanshupathak9.github.io/eta-watch](https://devanshupathak9.github.io/eta-watch/)

## Web app

A static site with no backend, no npm dependencies and no third-party scripts. The files in [`web/`](web/) are exactly what your browser runs.

```bash
python3 -m http.server 8000 -d web     # then open http://localhost:8000
node --test web/tests/*.test.mjs       # unit tests, nothing to install
```

**Deploying to Vercel:** import the repo, set **Root Directory** to `web`, choose the *Other* preset, and leave the build command empty. [`web/README.md`](web/README.md) covers the trust model, browser limits (keep the tab open; sound needs one tap), and contribution rules.

---

## Contributing

Issues and pull requests are welcome. Before you change the polling, expiry or trend logic, read [`CLAUDE.md`](CLAUDE.md): its "Things that will bite you" section lists bugs that already shipped once. For the web app, keep the trust model intact. Network code goes only in `web/js/google.js`, and no third-party scripts are allowed.

## License

[MIT](LICENSE)
