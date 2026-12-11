#!/usr/bin/env python3
"""Sync the local WHOOP DB to Cloudflare D1 over the REST API (incremental).

Needs in .env:
  CF_API_TOKEN=...            # token with Account > D1 > Edit
  CF_D1_DATABASE_ID=<your-d1-database-id>   # e.g. a D1 DB named "whoop-backup"
The account id is auto-discovered from the token. Data goes straight to your
Cloudflare account; it never passes through any chat/LLM context.

Run:
  python cloud_sync.py          # full: archive tables + everything new from the strap
  python cloud_sync.py --fast   # quick: only new strap heart rate, battery, logs, sync state
  python cloud_sync.py --auto   # what the launchd job runs: --fast, plus a full push every 25 min
  python cloud_sync.py --force  # full, and resend rows even if they haven't changed (e.g. a new D1)

Only rows that changed since the last push are sent, and heart rate goes up as 10-second
buckets, to stay well under D1's free 100,000 written rows a day.

The cloud dashboard (worker/) reads this database. Run --fast every few minutes
(launchd: com.whoop.cloudsync.plist) so your phone stays current.
Set WHOOP_HOME to read .env from another folder.
"""
import math, os, requests, sys, time, json
import alerts, config, db, metrics, scores, sleep, stress

HERE = config.HERE
HOME = os.environ.get("WHOOP_HOME") or HERE
CF = "https://api.cloudflare.com/client/v4"

EST_TABLE = ("CREATE TABLE IF NOT EXISTS estimates (date TEXT, kind TEXT, version TEXT, value REAL, ok INTEGER, "
             "why TEXT, row TEXT, inputs TEXT, computed_at REAL, PRIMARY KEY (date, kind, version))")
SCHEMA = [
 "CREATE TABLE IF NOT EXISTS api_recovery (cycle_id INTEGER PRIMARY KEY, sleep_id TEXT, created_at TEXT, score_state TEXT, recovery_score REAL, resting_hr REAL, hrv_rmssd_ms REAL, spo2 REAL, skin_temp_c REAL)",
 "CREATE TABLE IF NOT EXISTS api_sleep (id TEXT PRIMARY KEY, start TEXT, end TEXT, nap INTEGER, resp_rate REAL, sleep_perf REAL, sleep_consistency REAL, sleep_efficiency REAL, total_in_bed_ms INTEGER, total_awake_ms INTEGER, total_light_ms INTEGER, total_sws_ms INTEGER, total_rem_ms INTEGER, disturbances INTEGER)",
 "CREATE TABLE IF NOT EXISTS api_cycle (id INTEGER PRIMARY KEY, start TEXT, end TEXT, score_state TEXT, strain REAL, avg_hr REAL, max_hr REAL, kilojoule REAL)",
 "CREATE TABLE IF NOT EXISTS api_workout (id TEXT PRIMARY KEY, start TEXT, end TEXT, sport_name TEXT, score_state TEXT, strain REAL, avg_hr REAL, max_hr REAL, kilojoule REAL, distance_m REAL)",
 "CREATE TABLE IF NOT EXISTS api_profile (key TEXT PRIMARY KEY, value TEXT)",
 "CREATE TABLE IF NOT EXISTS ble_hr (ts REAL PRIMARY KEY, hr INTEGER, rr_ms TEXT)",
 "CREATE TABLE IF NOT EXISTS device_soc (rtc INTEGER PRIMARY KEY, soc_pct REAL, subsystem TEXT, seen REAL)",
 "CREATE TABLE IF NOT EXISTS device_logs (rtc INTEGER, subsystem TEXT, message TEXT, seq INTEGER, PRIMARY KEY (rtc, subsystem, message))",
 "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)",
 # Strava workout heart rate, one row per 10 s, so the phone can draw a workout's graph
 "CREATE TABLE IF NOT EXISTS ext_hr (workout_id TEXT, ts INTEGER, hr INTEGER, PRIMARY KEY (workout_id, ts))",
 sleep.SCHEMA,
 EST_TABLE,
 stress.SCHEMA,
]
# Cloudflare D1's free plan allows 100,000 written rows a day, and an index on a written column
# counts as one more. ts is already the primary key, so this index only doubled every write.
DROP = ["DROP INDEX IF EXISTS idx_ble_hr_ts"]
MIGRATIONS = ["ALTER TABLE api_workout ADD COLUMN zone_raw TEXT",   # safe to fail if present
              "ALTER TABLE api_workout ADD COLUMN kcal REAL",
              "ALTER TABLE api_workout ADD COLUMN source TEXT"]   # whoop / strava / manual: the app's badge
# The strap's clock (rtc) starts again after a reboot, so it can't order rows. These carry the
# order the Mac saw them in: `seen` for battery reports, `seq` (the local rowid) for log lines.
DEVICE_MIGRATIONS = ["ALTER TABLE device_soc ADD COLUMN seen REAL", "ALTER TABLE device_logs ADD COLUMN seq INTEGER"]

ARCHIVE = {
 "api_recovery": "cycle_id,sleep_id,created_at,score_state,recovery_score,resting_hr,hrv_rmssd_ms,spo2,skin_temp_c",
 "api_sleep": "id,start,end,nap,resp_rate,sleep_perf,sleep_consistency,sleep_efficiency,total_in_bed_ms,total_awake_ms,total_light_ms,total_sws_ms,total_rem_ms,disturbances",
 "api_cycle": "id,start,end,score_state,strain,avg_hr,max_hr,kilojoule",
 "api_workout": "id,start,end,sport_name,score_state,strain,avg_hr,max_hr,kilojoule,distance_m,zone_raw,kcal,source",
}
PROFILE_KEYS = ("first_name",)  # only what the dashboard shows
# Strava workouts carry no WHOOP zone_raw; their seconds per zone (workout_zones, from the heart-rate
# stream) ride in that column as {"workout_zones": {"1": s, ...}}, so the phone needs no extra table
# or extra writes. The worker unpacks it into the shape dashboard.py serves.
WORKOUT_SQL = ("SELECT id,start,end,sport_name,score_state,strain,avg_hr,max_hr,kilojoule,distance_m,"
               "CASE WHEN COALESCE(zone_raw, '') IN ('', '{}', 'null') THEN "
               "(SELECT CASE WHEN COUNT(*) THEN json_object('workout_zones', json(json_group_object(zone, seconds))) END "
               " FROM workout_zones z WHERE z.workout_id = api_workout.id) "
               "ELSE zone_raw END AS zone_raw, ROUND(" + db.WORKOUT_KCAL_SQL + ") AS kcal, source FROM api_workout")
META_KEYS = ("last_ble_sync", "api_since", "live_hr_now", "battery_now", "pack_battery_now", "stress_baseline")


def env():
    return config.env(os.path.join(HOME, ".env"))


CTRL = {i: None for i in range(32) if i not in (9, 10)}  # strip control bytes (firmware text has some)


def esc(v):
    if v is None: return "NULL"
    if isinstance(v, bool): return "1" if v else "0"
    if isinstance(v, (int, float)):
        return "NULL" if isinstance(v, float) and not math.isfinite(v) else repr(v)
    if isinstance(v, bytes): v = v.decode("utf-8", "replace")
    return "'" + str(v).translate(CTRL).replace("'", "''") + "'"


class D1:
    def __init__(self, token, acct, dbid):
        self.s = requests.Session()
        self.s.headers["Authorization"] = f"Bearer {token}"
        self.url = f"{CF}/accounts/{acct}/d1/database/{dbid}/query"

    def q(self, sql, ok_fail=False, tries=3):
        # a dropped or slow link (e.g. right after the Mac wakes) gets two more tries;
        # every statement here is an upsert, so sending one twice is harmless
        for i in range(tries):
            try:
                r = self.s.post(self.url, json={"sql": sql}, timeout=60)
                if r.status_code < 500 or i == tries - 1:
                    break
            except (requests.ConnectionError, requests.Timeout):
                if i == tries - 1:
                    raise
            time.sleep(3 * (i + 1))
        try:
            j = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        except ValueError:
            j = {}
        if not isinstance(j, dict):
            j = {}
        if r.status_code >= 400 or not j.get("success"):
            if ok_fail:
                return None
            raise RuntimeError(f"D1 {r.status_code}: {str(j.get('errors') or r.text)[:300]}")
        return j

    def upsert(self, table, cols, rows, chunk=100):
        collist = cols.split(",")
        for i in range(0, len(rows), chunk):
            part = rows[i:i + chunk]
            vals = ",".join("(" + ",".join(esc(r[k]) for k in collist) + ")" for r in part)
            self.q(f"INSERT OR REPLACE INTO {table} ({cols}) VALUES {vals};")
        return len(rows)


def discover_account(token):
    r = requests.get(f"{CF}/accounts", headers={"Authorization": f"Bearer {token}"}, timeout=30)
    r.raise_for_status()
    accts = r.json().get("result") or []
    if not accts:
        raise RuntimeError("token has no accounts")
    return accts[0]["id"]


def has(c, t):
    return c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone() is not None


# The cloud copy of the strap's heart rate is one row per BUCKET seconds instead of one a
# second: the bucket's average heart rate and every beat (RR interval) in it, so HRV can still be
# worked out from it. At 1 Hz the strap alone wrote ~86,000 rows a day, close to D1's free limit.
BUCKET = 10


def hr_buckets(c, lo, hi):
    """Buckets starting in [lo, hi), from the local per-second rows."""
    return c.execute(
        f"SELECT CAST(ts / {BUCKET} AS INTEGER) * {BUCKET} AS ts, CAST(ROUND(AVG(hr)) AS INTEGER) AS hr, "
        "COALESCE(GROUP_CONCAT(NULLIF(rr_ms, ''), ' '), '') AS rr_ms "
        f"FROM ble_hr WHERE ts >= ? AND ts < ? AND hr > 0 GROUP BY CAST(ts / {BUCKET} AS INTEGER) ORDER BY ts",
        (lo, hi)).fetchall()


def push_ext(c, d1):
    """Each workout's Strava heart rate (ext_hr) in 10-second buckets, sent once per workout and
    again only when its number of buckets changes (state cloud_ext_pushed: {workout id: buckets})."""
    if not has(c, "ext_hr"):
        return 0
    done = json.loads(db.get_state(c, "cloud_ext_pushed") or "{}")
    n = 0
    for wid, cnt in c.execute(f"SELECT workout_id, COUNT(DISTINCT CAST(ts / {BUCKET} AS INTEGER)) FROM ext_hr "
                              "WHERE hr > 0 GROUP BY workout_id").fetchall():
        if done.get(wid) == cnt:
            continue
        rows = c.execute(f"SELECT workout_id, CAST(ts / {BUCKET} AS INTEGER) * {BUCKET} AS ts, "
                         "CAST(ROUND(AVG(hr)) AS INTEGER) AS hr FROM ext_hr WHERE workout_id = ? AND hr > 0 "
                         f"GROUP BY CAST(ts / {BUCKET} AS INTEGER) ORDER BY ts", (wid,)).fetchall()
        d1.q(f"DELETE FROM ext_hr WHERE workout_id = {esc(wid)}")
        n += d1.upsert("ext_hr", "workout_id,ts,hr", rows, chunk=200)
        done[wid] = cnt
        db.set_state(c, "cloud_ext_pushed", json.dumps(done))
    return n


def push_hr(c, d1, fast):
    """Complete buckets after the watermark (`cloud_hr_ts`, the end of the last bucket pushed).
    The bucket still filling waits for the next run."""
    mark = float(db.get_state(c, "cloud_hr_ts", "0") or 0)
    if fast and mark == 0:
        mark = time.time() - 2 * 86400  # first fast run: last two days only
    lo = math.ceil(mark / BUCKET) * BUCKET   # a watermark from the per-second days: next whole bucket
    newest = c.execute("SELECT MAX(ts) FROM ble_hr").fetchone()[0]
    if newest is None:
        return 0
    hi = math.floor(newest / BUCKET) * BUCKET
    if hi <= lo:
        return 0
    rows = hr_buckets(c, lo, hi)
    d1.upsert("ble_hr", "ts,hr,rr_ms", rows, chunk=200)
    db.set_state(c, "cloud_hr_ts", str(hi))
    return len(rows)


def push_late_hr(c, d1, batch=5000):
    """Heart rate decode.py filled in behind the watermark (stored history read late): push the
    buckets those seconds fall in again, rebuilt from every row now stored, then forget them.
    Returns how many buckets went up."""
    if not has(c, "cloud_hr_pending"):
        return 0
    sent = 0
    while True:
        late = [r[0] for r in c.execute("SELECT ts FROM cloud_hr_pending ORDER BY ts LIMIT ?", (batch,))]
        if not late:
            return sent
        want = {math.floor(t / BUCKET) * BUCKET for t in late}
        rows = [r for r in hr_buckets(c, min(want), max(want) + BUCKET) if r["ts"] in want]
        if rows:
            d1.upsert("ble_hr", "ts,hr,rr_ms", rows, chunk=200)
        c.executemany("DELETE FROM cloud_hr_pending WHERE ts = ?", [(t,) for t in late])
        c.commit()
        sent += len(rows)


def only_changed(c, name, rows, key, force=False):
    """The rows that differ from what the last push of `name` sent (D1 counts a rewrite of an
    unchanged row as a write). `key` names the primary-key columns. Returns (rows, commit):
    call commit() once the rows are in D1."""
    import hashlib
    try:
        seen = {} if force else json.loads(db.get_state(c, f"cloud_sent_{name}") or "{}")
    except ValueError:
        seen = {}
    now, out = {}, []
    for r in rows:
        d = dict(r)
        k = "|".join(str(d[x]) for x in key)
        h = hashlib.sha1(json.dumps({x: v for x, v in d.items() if x != "computed_at"},
                                    sort_keys=True, default=str).encode()).hexdigest()[:16]
        now[k] = h
        if seen.get(k) != h:
            out.append(r)
    keep = {**seen, **now} if len(seen) < 5000 else now

    def commit():
        db.set_state(c, f"cloud_sent_{name}", json.dumps(keep))
    return out, commit


def push_changed(c, d1, name, table, cols, rows, key, force=False, chunk=100):
    rows, commit = only_changed(c, name, rows, key, force)
    if rows:
        d1.upsert(table, cols, rows, chunk=chunk)
    commit()
    return len(rows)


def main(fast=False, force=False):
    e = env()
    token = e.get("CF_API_TOKEN")
    dbid = e.get("CF_D1_DATABASE_ID")
    if not token or not dbid:
        print("Set CF_API_TOKEN and CF_D1_DATABASE_ID in .env first.")
        print("Create a token at https://dash.cloudflare.com/profile/api-tokens")
        print("  -> Custom token, permission: Account > D1 > Edit")
        return
    acct = e.get("CF_ACCOUNT_ID") or discover_account(token)
    d1 = D1(token, acct, dbid)
    c = db.connect()
    # Autocommit: every local write here (a watermark, a sent-rows note) is saved at once.
    # Held in one transaction, the database stayed locked for writing through every upload
    # to D1, minutes when D1 was slow or refusing writes, and decode gave up on it ("database
    # is locked"): the night of 10-11 Dec 2026 sat undecoded until the next pass.
    c.isolation_level = None
    try:
        pushed = {}

        if not fast:
            for s in SCHEMA:
                d1.q(s)
            for m in MIGRATIONS:
                d1.q(m, ok_fail=True)
            for table, cols in ARCHIVE.items():
                if table == "api_workout" and has(c, "workout_zones"):
                    rows = c.execute(WORKOUT_SQL).fetchall()
                elif table == "api_workout":           # kcal is worked out, not stored (db.WORKOUT_KCAL_SQL)
                    rows = c.execute(f"SELECT {cols.replace(',kcal,source', '')}, ROUND({db.WORKOUT_KCAL_SQL}) AS kcal, source FROM api_workout").fetchall()
                else:
                    rows = c.execute(f"SELECT {cols} FROM {table}").fetchall()
                pushed[table] = push_changed(c, d1, table, table, cols, rows, [cols.split(",")[0]], force)
            prof = c.execute(f"SELECT key,value FROM api_profile WHERE key IN ({','.join('?' * len(PROFILE_KEYS))})", PROFILE_KEYS).fetchall()
            pushed["api_profile"] = push_changed(c, d1, "api_profile", "api_profile", "key,value", prof, ["key"], force)
            pushed["ext_hr"] = push_ext(c, d1)
        if not db.get_state(c, "cloud_hr_index_dropped"):
            for q in DROP:
                d1.q(q, ok_fail=True)
            db.set_state(c, "cloud_hr_index_dropped", "1")

        # Rows from before the strap's first reading (empty stress windows, a first day too short to
        # score) were deleted locally; delete them from D1 too, once per first-reading time.
        first = stress.first_reading(c)
        if first and db.get_state(c, "cloud_purged_before") != str(first):
            day0 = scores.first_day(c)
            d1.q(f"DELETE FROM stress WHERE ts + {stress.WINDOW} <= {float(first)}")
            d1.q(f"DELETE FROM estimates WHERE date < '{day0}'")
            # heart rate (10-second buckets) and nights from before the first reading, when the
            # start moves later (readings before a date were deleted on purpose)
            d1.q(f"DELETE FROM ble_hr WHERE ts < {int(first // 10 * 10)}")
            d1.q(f"DELETE FROM sleep_night WHERE onset < {float(first)}", ok_fail=True)
            # scores from the first day on that no longer exist here (a night that was deleted)
            have = {(r[0], r[1], r[2]) for r in c.execute("SELECT date, kind, version FROM estimates WHERE date >= ?", (day0,))}
            res = d1.q(f"SELECT date, kind, version FROM estimates WHERE date >= '{day0}'")
            lit = lambda v: "'" + str(v).replace("'", "''") + "'"
            for r in ((res.get("result") or [{}])[0].get("results") or []):
                if (r["date"], r["kind"], r["version"]) not in have:
                    d1.q(f"DELETE FROM estimates WHERE date = {lit(r['date'])} AND kind = {lit(r['kind'])} "
                         f"AND version = {lit(r['version'])}")
            db.set_state(c, "cloud_purged_before", str(first))

        # Heart rate deleted here as noise (the strap off the wrist, decode.mark_cold): delete
        # the same 10-second buckets in D1, then forget the spans.
        drop = json.loads(db.get_state(c, "cloud_hr_drop") or "[]")
        for lo, hi in drop:
            d1.q(f"DELETE FROM ble_hr WHERE ts >= {int(math.ceil(lo / BUCKET) * BUCKET)} AND ts < {int(hi)}")
        if drop:
            db.set_state(c, "cloud_hr_drop", "[]"); c.commit()
        pushed["hr_dropped_spans"] = len(drop)

        # Strap heart rate: 10-second buckets, incremental from a watermark kept in the local DB.
        pushed["ble_hr"] = push_hr(c, d1, fast)
        pushed["ble_hr"] += push_late_hr(c, d1)

        if (has(c, "device_soc") or has(c, "device_logs")) and not db.get_state(c, "cloud_device_schema"):
            for s in SCHEMA[6:8]:                              # a fast run can come before any full one
                d1.q(s)
            for m in DEVICE_MIGRATIONS:
                d1.q(m, ok_fail=True)                          # fails when the column is already there
            db.set_state(c, "cloud_device_schema", "1")
        if has(c, "device_soc"):
            db.add_columns(c, [("device_soc", "seen", "REAL")])      # a database decode.py hasn't touched since
            soc = c.execute("SELECT rtc,soc_pct,subsystem,seen FROM device_soc "
                            "ORDER BY COALESCE(seen, 0) DESC, rtc DESC LIMIT 200").fetchall()
            pushed["device_soc"] = push_changed(c, d1, "device_soc", "device_soc", "rtc,soc_pct,subsystem,seen", soc, ["rtc"], force)
        if has(c, "device_logs"):
            logs = c.execute("SELECT rtc,subsystem,replace(message, char(0), '') AS message, rowid AS seq "
                             "FROM device_logs ORDER BY rowid DESC LIMIT 120").fetchall()
            pushed["device_logs"] = push_changed(c, d1, "device_logs", "device_logs", "rtc,subsystem,message,seq", logs,
                                                 ["rtc", "subsystem", "message"], force)

        # last nights' sleep (sleep.py): small, so the last 30 go up every run
        if has(c, "sleep_night"):
            d1.q(sleep.SCHEMA)
            if not db.get_state(c, "cloud_sleep_trace"):      # the per-minute trace came later
                d1.q("ALTER TABLE sleep_night ADD COLUMN trace TEXT", ok_fail=True)
                db.set_state(c, "cloud_sleep_trace", "1")
            db.add_columns(c, [("sleep_night", "trace", "TEXT")])
            nights = c.execute(f"SELECT {sleep.COLS} FROM sleep_night ORDER BY date DESC LIMIT 30").fetchall()
            pushed["sleep_night"] = push_changed(c, d1, "sleep_night", "sleep_night", sleep.COLS, nights, ["date"], force)

        # strap score estimates (scores.py): every version, small, changes through the day
        if has(c, "estimates"):
            if not db.get_state(c, "cloud_est_schema"):        # a fast run can come before any full one
                d1.q(EST_TABLE)
                db.set_state(c, "cloud_est_schema", "1")
            est = c.execute("SELECT date,kind,version,value,ok,why,row,inputs,computed_at FROM estimates "
                            "WHERE computed_at > ?", (float(db.get_state(c, "cloud_est_ts", "0") or 0),)).fetchall()
            # scores.update() runs every few minutes and stamps computed_at even when nothing changed
            pushed["estimates"] = push_changed(c, d1, "estimates", "estimates", "date,kind,version,value,ok,why,row,inputs,computed_at",
                                               est, ["date", "kind", "version"], force)
            if est:
                db.set_state(c, "cloud_est_ts", str(max(r["computed_at"] for r in est)))
        # stress monitor (stress.py): windows that changed since the last push (today and yesterday)
        if has(c, "stress"):
            if not db.get_state(c, "cloud_stress_schema"):
                d1.q(stress.SCHEMA)
                db.set_state(c, "cloud_stress_schema", "1")
            st = c.execute(f"SELECT {stress.COLS} FROM stress WHERE computed_at > ? AND date >= ?",
                           (float(db.get_state(c, "cloud_stress_ts", "0") or 0),
                            time.strftime("%Y-%m-%d", time.localtime(time.time() - 2 * 86400)))).fetchall()
            pushed["stress"] = d1.upsert("stress", stress.COLS, st)
            if st:
                db.set_state(c, "cloud_stress_ts", str(max(r["computed_at"] for r in st)))
        meta = [{"key": k, "value": db.get_state(c, k)} for k in META_KEYS if db.get_state(c, k) is not None]
        # the stress baseline in use and the health alerts that are on (alerts.py), for the cloud app
        try:
            meta.append({"key": "health_alerts", "value": json.dumps(alerts.active(c))})
        except Exception as ex:
            print("alerts error:", ex)
        meta.append({"key": "scores_version", "value": scores.current(c)})
        meta.append({"key": "last_cloud_sync", "value": str(time.time())})
        counts = {t: c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("api_recovery", "api_sleep", "api_cycle", "api_workout", "ble_hr", "ble_raw")}
        meta.append({"key": "local_counts", "value": json.dumps(counts)})
        meta.append({"key": "coverage", "value": json.dumps(metrics.coverage_days(c, 7))})   # Device page
        # today's resting heart rate and HRV, the same numbers the Mac's /api/summary gives
        # (from every beat, not the phone site's 10-second buckets)
        try:
            import learn
            midnight, tomorrow = metrics.day_bounds(0)
            st = metrics.day_stats(c, midnight, tomorrow, learn.high_hr(c)) or {}
            import collector
            due = collector.strava_due()
            if due is not None:
                meta.append({"key": "strava_json", "value": json.dumps({
                    "checked": float(db.get_state(c, "strava_checked_at") or 0) or None, "next": due,
                    "ok": db.get_state(c, "strava_ok") != "0"})})
            meta.append({"key": "today_ext_json", "value": json.dumps(
                {"date": time.strftime("%Y-%m-%d"), "hr": scores.ext_fill(c, midnight, tomorrow)})})
            meta.append({"key": "today_json", "value": json.dumps(dict(
                {k: st.get(k) for k in ("rmssd", "n_rr", "resting", "high_s", "recorded_s")},
                date=time.strftime("%Y-%m-%d")))})
        except Exception as e:  # the stats are a nicety; never block the sync on them
            print("today stats failed:", e)
        # Home screen and training load, computed here so the cloud app shows the same numbers
        try:
            import home, readiness, training
            meta.append({"key": "home_json", "value": json.dumps(home.summary(c), default=str)})
            meta.append({"key": "training_json", "value": json.dumps(
                {"load": training.summary(c), "readiness": readiness.evaluate(c)}, default=str)})
        except Exception as ex:
            print("home snapshot error:", ex)
        try:
            import insights
            meta.append({"key": "insights_json", "value": json.dumps(insights.summary(c), default=str,
                                                                     separators=(",", ":"))})
        except Exception as ex:
            print("insights snapshot error:", ex)
        pushed["meta"] = push_changed(c, d1, "meta", "meta", "key,value", meta, ["key"], force)
        c.commit()
        print("cloud sync complete:", ", ".join(f"{k} {v}" for k, v in pushed.items()), f"-> D1 {dbid[:8]}…")
    finally:
        d1.s.close()
        c.close()


def auto():
    """For the every-few-minutes job: quick push, plus a full push every 25 minutes."""
    c = db.connect()
    try:
        last_full = float(db.get_state(c, "cloud_full_at", "0") or 0)
        full = time.time() - last_full > 25 * 60
        main(fast=not full)
        if full:
            db.set_state(c, "cloud_full_at", str(time.time())); c.commit()
    finally:
        c.close()


if __name__ == "__main__":
    if "--auto" in sys.argv:
        auto()
    else:
        main(fast="--fast" in sys.argv, force="--force" in sys.argv)
