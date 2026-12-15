# Vitals for an Apple Health tracker (HLTH Band 1.0)

A second, separate copy of the Vitals phone site, for a band that writes to Apple Health instead
of a strap read by a Mac. An iOS Shortcut on her iPhone sends the last 36 hours of Health samples
each morning. Her own Cloudflare Worker stores them in her own D1 database and works out the scores
itself. No Mac and no Windows PC are involved, and none of her data passes through your Mac or this repo.

The scores use the same methods as your site: our own, built on published research (the
`generic-v1` model in `scores.py`, `energy.py` and `bodyage.py`). They aren't the band maker's
numbers, and they aren't WHOOP's.

```text
iPhone: HLTH app -> Apple Health -> Shortcut (each morning)
            | POST /api/ingest, Bearer token
            v
her Worker (worker/src/hlth.js) -> her D1: samples -> scores -> the same tables/snapshots
            ^
            | password or passkey
her phone browser: the same static/ front end as your site
```

## 1. Create her Cloudflare account and deploy

Do this with her, logged in to her own account. Nothing here uses your account, and
`deploy-hlth.sh` refuses to run if the account, token, Worker name or D1 database matches yours.

1. Sign up at <https://dash.cloudflare.com/sign-up> with her email. The free plan is enough to start
   (see "CPU time" below).
2. Copy her **Account ID**: Dashboard > Workers & Pages > right-hand column.
3. Make an API token in her account: My Profile > API Tokens > Create Token > Custom token, with
   permissions **Account > Workers Scripts > Edit** and **Account > D1 > Edit**, limited to her
   account. Copy it once.
4. On any computer with Node 20 or later and this repo checked out:

   ```bash
   cd whoop-tools/worker
   ```

   ```bash
   HLTH_ACCOUNT_ID=<her account id> CLOUDFLARE_API_TOKEN=<her token> HLTH_TZ=Europe/Madrid ./deploy-hlth.sh
   ```

   Set `HLTH_TZ` to her time zone (an IANA name). The script:
   - creates the D1 database `vitals-hlth` in her account (or reuses it),
   - deploys the Worker `vitals-hlth`, with an hourly cron that reruns the scores,
   - sets three secrets once: `SESSION_SECRET` (random), `DASH_PASSWORD` and `INGEST_TOKEN`.
     Unless you pass `HLTH_DASH_PASSWORD` / `HLTH_INGEST_TOKEN`, it makes them up and saves them in
     `worker/hlth/.dash_password` and `worker/hlth/.ingest_token`. Both files are gitignored; open
     them to read the values. Give her the password, put the token in her Shortcut, then delete both files.

   Optional settings: `HLTH_SITE_TITLE` (the browser tab and Home Screen name, default `Vitals`;
   kept in her Worker's settings, not in this repo), `HLTH_WORKER_NAME`, `HLTH_D1_NAME`, and
   `HLTH_HR_HOLD_MIN` (default 10: how many minutes back one heart-rate reading may stand for, see below).
5. Open the `https://vitals-hlth.<her-subdomain>.workers.dev` URL it prints. On her iPhone, sign in,
   add the passkey it offers, then use Share > Add to Home Screen.
6. On Home, tap "Add your body data" under Calories. Sex, weight, height and year of birth are kept
   in her D1 database only. Calories and body age need them.

### CPU time

A rescore after each ingest took 25–60 ms wall time on `wrangler dev` with a week of data,
including the D1 reads and writes. The free plan allows 10 ms of CPU per request. Wall time
includes waiting on D1, so it may fit, but it isn't guaranteed. If her Worker's Metrics page shows
"exceeded CPU" errors, switch her account to Workers Paid ($5/month). No code change is needed.

## 2. The iOS Shortcut

Build it in the Shortcuts app on her iPhone. It reads each type below for the last 36 hours, turns
each sample into one text line `start|end|value|source`, and POSTs them all as one JSON body.
Sending the same samples twice changes nothing, so overlapping 36-hour windows are safe. So is
running it by hand.

**Setup at the top:**

1. **Date** (Current Date).
2. **Adjust Date**: Subtract 36 hours from Date. Rename the result **Since**.

**For each type, repeat steps 3–7** (Heart Rate, Sleep Analysis, Heart Rate Variability, Resting
Heart Rate, Steps, Active Energy):

3. **Find Health Samples** where **Type** is *Heart Rate* and **Start Date** is after *Since*.
   Sort by Start Date, oldest first, and turn Limit off.
4. **Repeat with Each** item in Health Samples.
5. Inside the repeat, a **Text** action:
   `Repeat Item.Start Date|Repeat Item.End Date|Repeat Item.Value|Repeat Item.Source`.
   Insert each part as a variable: tap *Repeat Item*, pick the property, and for both dates set
   **Date Format: ISO 8601** with the time included. Type the `|` characters between them.
6. After End Repeat: **Combine Text** (Repeat Results) with **New Lines**.
7. **Set Variable**: name it `hr` (then `sleep`, `hrv`, `rhr`, `steps`, `active_energy`).

What the server accepts: a value like `72 count/min` or `45,5` is fine (it reads the number). Sleep
values can be the stage names Health shows ("In Bed", "Asleep", "Core", "Deep", "REM", "Awake") or
their numbers 0–5. Lines it can't read are skipped and counted in the reply's `dropped`.

**Workouts** (if *Workouts* is in the Type list of Find Health Samples on her iOS version): the
same steps, with the line `Start Date|End Date|Workout Type|Total Energy|Total Distance|Source`,
into a variable `workouts`. Give the distance in metres if you can choose the unit. Leave the
field empty if not. If her band doesn't log workouts to Health, skip this step: the scores still
work, and Activity simply shows none.

**Send it:**

8. **Dictionary** with text keys: `v` = `1`, `hr`, `sleep`, `hrv`, `rhr`, `steps`,
   `active_energy`, `workouts`, each set to its variable.
9. **Get Contents of URL**:
   - URL: `https://vitals-hlth.<her-subdomain>.workers.dev/api/ingest`
   - Method: **POST**
   - Headers: `Authorization` = `Bearer <INGEST_TOKEN>` (one space after Bearer)
   - Request Body: **File**, set to the Dictionary. Shortcuts sends a dictionary as JSON; if her
     version offers "JSON" as the body type instead, choose that and add the same keys.
10. Optional: **Get Dictionary Value** `ok` from Contents of URL, then **If** it isn't `true`,
    **Show Notification** with Contents of URL. The reply says what was stored, for example
    `{"ok":true,"stored":{"hr":290,"sleep":24,...},"scored":{...}}`, or why it was refused.

Run it once by hand. iOS asks to allow Health access for each type: allow all of them. Then open
her site; Home should fill within seconds.

The token is in the Shortcut's text, so don't share the Shortcut. If it leaks, set a new
`INGEST_TOKEN` (`npx wrangler secret put INGEST_TOKEN --config hlth/wrangler.jsonc`) and paste it
into the Shortcut.

### HRV by hand: the "Log HRV" Shortcut

If the band doesn't write HRV to Health, she can type the HRV the HLTH app shows each morning.
A second Shortcut, run by hand (or from a Home Screen icon):

1. **Ask for Input**: Number, prompt "HRV from the HLTH app (ms)".
2. **Date** (Current Date).
3. **Text**: `Date|Date|Provided Input|Log HRV`, both dates in ISO 8601 with time.
4. **Dictionary**: `v` = `1`, `hrv` = the Text.
5. **Get Contents of URL**: the same URL, method, header and body as the main Shortcut.

When a night has no HRV samples (from 30 minutes before falling asleep to 30 minutes after waking),
her Worker takes the first HRV reading from 30 minutes to 6 hours after waking, so a morning
reading, typed or measured by the band on demand, counts for last night. Recovery compares it with
her own usual on a log scale, so it works as long as she keeps using the same source.

### Run it each morning (personal automation)

1. Shortcuts > **Automation** > **+** > **Time of Day**, for example 09:30, **Daily**.
2. Choose **Run Immediately** and turn off **Notify When Run**.
3. Action: **Run Shortcut** > the Shortcut above.

iOS keeps Health data locked while the iPhone is locked, so a run at a moment the phone is locked
may read nothing. Pick a time she usually has the phone in hand, and/or add a second automation:
**App** > *Health* (or the band's app) > **Is Opened** > Run Immediately. Extra runs are harmless.
Check after the first few mornings that the night shows up.

## 3. What each score is based on with her band

| Card | Based on | Differences from your strap |
|---|---|---|
| **Sleep** | The band's own Sleep Analysis samples: the main sleep (asleep stretches less than an hour apart) that ends before 14:00. Time asleep against need: an 8 h baseline (her own median after 14 nights, kept within 7–9 h), plus yesterday's strain term and part of last night's shortfall. | The night comes from the band's detection, not our actigraphy. Light/deep/REM are the band's own stages: Trends and the hypnogram show them. No heart-rate coverage gate on sleep. |
| **Recovery** | Last night's resting heart rate and HRV against her usual (median of her last 30 nights, from the third night on), plus the sleep score. | Resting heart rate is the calmest 30 minutes asleep with at least 3 readings (yours: the calmest 5 minutes of per-second data). If there are none, Health's resting-heart-rate sample for that day is used. HRV is whatever reaches Health from the band (Health stores SDNN), or a morning value typed with the Log HRV Shortcut. Recovery compares it with her own usual on a log scale, so the scale difference cancels. Without HRV, recovery uses resting heart rate and sleep only (`basis: rhr+sleep`), with default weights that weren't fitted to anyone. |
| **Strain** | Heart rate as a share of her heart rate reserve, minutes per zone, the same weights and 0–21 curve. Max HR = 208 − 0.7 × age. | Readings come every few minutes, not every second. Each reading stands for the time back to the previous one, up to `HR_HOLD_MIN` (10 min by default). A day counts once those readings cover 85% of it. A day with the band off for hours is held back, and the app says why. Short hard efforts between readings are missed, so strain reads lower than with second-by-second data. |
| **Calories** | Mifflin–St Jeor resting rate plus Keytel above 35% of reserve, as `energy.py`. | Same sparse-reading rule. Without body data, a workout's calories come from Health's Active Energy for it. |
| **Body age** | Resting heart rate, activity minutes (moderate/vigorous by % of max HR), sleep length and regularity, strength sessions: the same studies and caps as `bodyage.py`. | Activity minutes come from sparse readings, so they're coarse. |
| **Activity / training load** | Workouts from Health, with strain, zones and calories from the heart rate during each one. | No Strava Relative Effort, so a session's load is Edwards TRIMP (minutes at 50–60% … 90–100% of max HR, ×1–5). The acute:chronic ratio means little until about 4 weeks of workouts exist. |
| **Respiratory rate, skin temperature, stress** | Not available. | These need beat-to-beat intervals or a skin sensor. The cards say so. |

### If a metric is missing, check in Health

- **Health app > Browse > Heart > Heart Rate > Show All Data**: readings from the band should
  appear every few minutes. If they're 30 minutes or more apart, set the band's heart-rate
  monitoring interval to the shortest option in its app (HLTH / QWatch Pro > health monitoring
  settings). Otherwise strain and calories will mostly be "held back".
- **Heart Rate > Data Sources & Access**: the band's app must be allowed to **write** Heart Rate,
  Sleep, and (if it offers them) Heart Rate Variability and Resting Heart Rate. The Shortcut must
  be allowed to **read** them (Settings > Privacy & Security > Health > Shortcuts).
- **Browse > Sleep**: nights should show stages. "In Bed" only, with no asleep samples, gives no
  night: the band isn't writing sleep.
- **Browse > Heart > Heart Rate Variability**: if empty, the band doesn't write HRV (the maker
  claims HRV, but it may stay inside their app). Recovery then runs without it.
- **Blood pressure and stress** from the band aren't used even if they reach Health: the site has
  no score for them.

## 4. For developers

- Code: `worker/src/hlth.js` (entry: ingest, body data, sync, cron), `worker/src/health/`
  (`ingest.js`, `model.js` with the ported methods, `score.js`, `snapshots.js`, `tz.js`). It reuses
  `worker/src/index.js` unchanged, except that `authed` is now exported. The front end changes are
  in `static/home.js`, behind `home_json.site` (absent on your site): the dial note, the hint
  when there's no HRV, and the body-data dialog text.
- Tests, synthetic data only:

  ```bash
  cd whoop-tools/worker && node --test test/*.test.js
  ```

  `test/parity.py` runs the Python modules on made-up per-second data in a temp database, and
  `parity.test.js` checks the JS port gives the same numbers: usual, strain, energy, workout strain,
  sleep, recovery, body age and training load. `test/synth.js` makes a made-up Apple Health week,
  with gaps, a night without HRV and two workouts.
- Run her site locally with a local D1 and made-up secrets (`worker/hlth/.dev.vars`):

  ```bash
  ./deploy-hlth.sh dev
  ```

  ```bash
  node test/synth.js 2026-12-15 7 > /tmp/batch.json
  ```

  ```bash
  curl -X POST localhost:8788/api/ingest -H "Authorization: Bearer $(grep ^INGEST_TOKEN= hlth/.dev.vars | cut -d= -f2-)" -H "Content-Type: application/json" --data-binary @/tmp/batch.json
  ```

  On `http://localhost` only, her Worker drops the cookie's `Secure` flag so the browser keeps it.
  A deployed site is https and keeps it.
- Her pages: `hlth.js` serves the shared `static/index.html` with `data-site="health"`, the title
  from `SITE_TITLE`, and `static/health-site.{css,js}`. Those reword the strap/Mac/Strava text as the
  app writes it and hide what can't work without the strap (live heart rate, stress, the alarm, the
  Device page). Your own site never loads them.
