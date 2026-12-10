#!/usr/bin/env python3
"""Strava OAuth2 client + incremental sync to SQLite.

First run:  python strava_sync.py login   (opens browser, stores tokens locally)
Then:       python strava_sync.py sync     (pulls new activities, zones, time-in-zone)

Credentials come from .env; tokens are stored in .strava_tokens.json (gitignored).
"""
import os, json, time, sys, secrets, threading, webbrowser, urllib.parse, fcntl
import http.server, socketserver
import requests
import config, db

HERE = config.HERE
TOKENS = os.path.join(HERE, ".strava_tokens.json")
AUTH_URL  = "https://www.strava.com/oauth/authorize"
TOKEN_URL = "https://www.strava.com/oauth/token"
API       = "https://www.strava.com/api/v3"
SCOPES    = "activity:read_all,profile:read_all"

env = config.env


def save_tokens(t):
    t["obtained_at"] = time.time()
    tmp = TOKENS + ".tmp"
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(t, f); f.flush(); os.fsync(f.fileno())
    os.replace(tmp, TOKENS)


def load_tokens():
    if not os.path.exists(TOKENS):
        return None
    with open(TOKENS) as f:
        return json.load(f)


# ---------------- OAuth ----------------
def login():
    e = env()
    cid = e.get("STRAVA_CLIENT_ID")
    csec = e.get("STRAVA_CLIENT_SECRET")
    redirect = "http://localhost:8765/callback"
    if not cid or cid == "your_strava_client_id_here":
        print("Fill STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET in whoop-tools/.env first."); return
    state = secrets.token_urlsafe(16)
    port = 8765
    params = {"client_id": cid, "redirect_uri": redirect, "response_type": "code",
              "approval_prompt": "auto", "scope": SCOPES, "state": state}
    auth = AUTH_URL + "?" + urllib.parse.urlencode(params)
    code_box = {}

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if "code" in q:
                code_box["code"] = q["code"][0]; code_box["state"] = q.get("state", [None])[0]
                self.send_response(200); self.end_headers()
                self.wfile.write(b"<h2>Strava connected. You can close this tab.</h2>")
            else:
                self.send_response(400); self.end_headers()

    srv = socketserver.TCPServer(("127.0.0.1", port), H)
    threading.Thread(target=srv.handle_request, daemon=True).start()
    print("Opening browser to authorize Strava... if it doesn't open, visit:\n", auth)
    webbrowser.open(auth)
    for _ in range(300):
        if "code" in code_box: break
        time.sleep(1)
    srv.server_close()
    if "code" not in code_box:
        print("No authorization received (timed out)."); return
    if code_box.get("state") != state:
        print("State mismatch — aborting for safety."); return
    r = requests.post(TOKEN_URL, data={
        "client_id": cid, "client_secret": csec,
        "code": code_box["code"], "grant_type": "authorization_code"}, timeout=30)
    r.raise_for_status(); save_tokens(r.json())
    print("Strava connected. Run: python strava_sync.py sync")


def access_token():
    with open(TOKENS + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        t = load_tokens()
        if not t: raise RuntimeError("Not logged in to Strava. Run: python strava_sync.py login")
        if time.time() < t.get("expires_at", 0) - 120:
            return t["access_token"]
        e = env()
        cid = e.get("STRAVA_CLIENT_ID")
        csec = e.get("STRAVA_CLIENT_SECRET")
        r = requests.post(TOKEN_URL, data={
            "client_id": cid, "client_secret": csec,
            "refresh_token": t["refresh_token"], "grant_type": "refresh_token"}, timeout=30)
        r.raise_for_status(); nt = r.json()
        nt.setdefault("refresh_token", t["refresh_token"])
        save_tokens(nt); return nt["access_token"]


def get(path, params=None, tries=5):
    for attempt in range(tries):
        h = {"Authorization": f"Bearer {access_token()}"}
        r = requests.get(API + path, headers=h, params=params, timeout=30)
        if r.status_code == 429 and attempt < tries - 1:
            try:
                wait = min(120.0, max(5.0, float(r.headers.get("X-RateLimit-Reset", 60))))
            except (ValueError, TypeError):
                wait = 60.0
            print(f"Strava 429 — waiting {wait:.0f}s")
            time.sleep(wait)
            continue
        if r.status_code == 429:
            print("Strava rate limit reached; will resume next sync.")
            raise _RateLimitStop()
        r.raise_for_status()
        return r.json()
    raise _RateLimitStop()


class _RateLimitStop(Exception):
    """Raised when Strava rate-limits us; we stop cleanly and resume next run."""


def _activities_after(after_ts, page_size=100):
    """Yield Strava activity summaries newer than Unix timestamp `after_ts`."""
    page = 1
    while True:
        items = get("/athlete/activities", {"after": int(after_ts), "per_page": page_size, "page": page})
        if not items:
            break
        for a in items:
            yield a
        if len(items) < page_size:
            break
        page += 1


def _map_activity(a):
    """Map a Strava activity summary → api_workout row dict."""
    start = a.get("start_date")          # UTC ISO-8601
    elapsed = a.get("elapsed_time") or 0
    end = None
    if start and elapsed:
        try:
            import datetime as dt
            s = dt.datetime.fromisoformat(start.replace("Z", "+00:00"))
            end = (s + dt.timedelta(seconds=elapsed)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        except Exception:
            pass
    kj = a.get("kilojoules")
    if kj is None:
        cal = a.get("calories")
        kj = cal * 4.184 if cal is not None else None
    return {
        "id": f"strava:{a['id']}",
        "start": start,
        "end": end,
        "sport_name": a.get("sport_type") or a.get("type") or "activity",
        "score_state": "SCORED",
        "strain": None,
        "avg_hr": a.get("average_heartrate"),
        "max_hr": a.get("max_heartrate"),
        "kilojoule": kj,
        "distance_m": a.get("distance"),
        "zone_raw": json.dumps({}),
        "source": "strava",
        "suffer_score": a.get("suffer_score"),
        "raw": json.dumps(a),
    }


def _load_zones(c):
    """Fetch /athlete/zones and store in `zones` table. Returns zones JSON or None."""
    try:
        z = get("/athlete/zones")
        fetched_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        c.execute("INSERT INTO zones(fetched_at, source, raw) VALUES(?,?,?)",
                  (fetched_at, "strava", json.dumps(z)))
        return z
    except _RateLimitStop:
        raise
    except Exception as ex:
        print("strava zones fetch error:", ex)
        return None


def _latest_zones(c):
    """Return the most recently stored Strava HR zones JSON dict, or None."""
    r = c.execute("SELECT raw FROM zones WHERE source='strava' ORDER BY fetched_at DESC LIMIT 1").fetchone()
    if r:
        try:
            return json.loads(r[0])
        except (ValueError, TypeError):
            pass
    return None


def _hr_zones_from_strava(zones_json):
    """Extract heart_rate zones as list of {min, max} dicts (Z1..Z5)."""
    try:
        return zones_json.get("heart_rate", {}).get("zones", [])
    except (AttributeError, TypeError):
        return []


def _fetch_activity_zones(activity_id):
    """Fetch time-in-zone for a single activity from Strava premium endpoint."""
    try:
        return get(f"/activities/{activity_id}/zones")
    except _RateLimitStop:
        raise
    except Exception:
        return None


def _zone_for_hr(hr, zones):
    """Return 1-based zone number (1..5) for given heart rate using zones list."""
    for i, z in enumerate(zones, 1):
        lo = z.get("min", 0)
        hi = z.get("max", 999)
        if lo <= hr < hi:
            return i
    return 5  # above all defined zones → Z5


def _fetch_hr_stream(activity_id):
    """(seconds from start, bpm) lists for one activity, or (None, None) when it has none.
    Raises _RateLimitStop so the sync can stop and resume next run."""
    try:
        s = get(f"/activities/{activity_id}/streams", {"keys": "heartrate,time", "key_by_type": "true"})
    except _RateLimitStop:
        raise
    except Exception:
        return None, None
    hr_data = (s.get("heartrate") or {}).get("data") or []
    time_data = (s.get("time") or {}).get("data") or []
    if not hr_data or len(hr_data) != len(time_data):
        return None, None
    return time_data, hr_data


STEP_MAX_S = 10   # a sample stands for at most this long: longer gaps are pauses, not time in a zone


def _clean_stream(time_data, hr_data, elapsed):
    """Drop samples stamped after the activity ended (a watch clock glitch put one 6 days late)."""
    if not elapsed:
        return time_data, hr_data
    keep = [(t, h) for t, h in zip(time_data, hr_data) if t is not None and 0 <= t <= elapsed + 60]
    return [t for t, _ in keep], [h for _, h in keep]


def _zones_from_samples(time_data, hr_data, zones):
    """Seconds in Z1..Z5; a sample counts for the time since the one before (first: 1 s),
    capped at STEP_MAX_S so a pause doesn't count as time in a zone."""
    zone_secs = {1: 0, 2: 0, 3: 0, 4: 0, 5: 0}
    for i, hr in enumerate(hr_data):
        dt = min(time_data[i] - time_data[i - 1], STEP_MAX_S) if i > 0 else 1
        z = _zone_for_hr(hr, zones)
        zone_secs[z] = zone_secs.get(z, 0) + dt
    return zone_secs


def _compute_zones_from_streams(activity_id, zones):
    """Fetch the HR stream and compute seconds-per-zone."""
    try:
        t, hr = _fetch_hr_stream(activity_id)
    except _RateLimitStop:
        return None, "failed"
    if not hr:
        return None, "no_data"
    return _zones_from_samples(t, hr, zones), "streams"


def _start_ts(row):
    import datetime as dt
    try:
        return dt.datetime.fromisoformat(row["start"].replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _store_hr_stream(c, workout_id, start_ts, time_data, hr_data):
    """Keep the activity's heart rate as absolute samples in ext_hr (replacing any earlier copy)."""
    c.execute("DELETE FROM ext_hr WHERE source='strava' AND workout_id=?", (workout_id,))
    c.executemany("INSERT OR REPLACE INTO ext_hr(ts, hr, source, workout_id) VALUES(?,?,?,?)",
                  [(start_ts + t, int(h), "strava", workout_id)
                   for t, h in zip(time_data, hr_data) if h and 25 <= h <= 240])


def _watermark(c):
    """Unix time to list activities after. The newest activity this sync fetched itself; else,
    when only the one-time connector import is there (no heart rate), from a day before its oldest
    activity, so those get their heart rate; else full history."""
    import datetime as dt
    def ts(s):
        try:
            return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
        except Exception:
            return None
    r = c.execute("SELECT start FROM api_workout WHERE source='strava' AND raw NOT LIKE '%imported_via%' "
                  "ORDER BY start DESC LIMIT 1").fetchone()
    if r and r[0] and ts(r[0]) is not None:
        return ts(r[0]) - 1
    r = c.execute("SELECT MIN(start) FROM api_workout WHERE source='strava' AND raw LIKE '%imported_via%'").fetchone()
    if r and r[0] and ts(r[0]) is not None:
        # connector rows carry local time without a zone: a day's margin covers any offset
        return ts(r[0]) - 86400
    return 0


def _store_workout_zones(c, workout_id, zone_secs, method):
    for zone, seconds in zone_secs.items():
        c.execute("INSERT OR REPLACE INTO workout_zones(workout_id, zone, seconds, method) VALUES(?,?,?,?)",
                  (workout_id, zone, seconds, method))


def rezone():
    """Rebuild every Strava workout's zones from the heart rate already stored (no API calls):
    drops samples past the activity's end, then recounts with pauses capped."""
    c = db.connect()
    try:
        zones = _hr_zones_from_strava(_latest_zones(c) or {})
        n = dropped = 0
        for wid, start, raw in c.execute("SELECT id, start, raw FROM api_workout WHERE source='strava'").fetchall():
            st = _start_ts({"start": start})
            elapsed = (json.loads(raw or "{}") or {}).get("elapsed_time")
            if st is None:
                continue
            if elapsed:
                dropped += c.execute("DELETE FROM ext_hr WHERE source='strava' AND workout_id=? AND (ts < ? OR ts > ?)",
                                     (wid, st, st + elapsed + 60)).rowcount
            rows = c.execute("SELECT ts, hr FROM ext_hr WHERE source='strava' AND workout_id=? ORDER BY ts", (wid,)).fetchall()
            if rows and zones:
                _store_workout_zones(c, wid, _zones_from_samples([r[0] - st for r in rows], [r[1] for r in rows], zones), "streams")
                n += 1
        c.commit()
        print(f"rezone: {n} workouts recounted, {dropped} stray samples dropped")
    finally:
        c.close()


# ---------------- run details ----------------
DETAIL_PER_RUN = 60   # detailed-activity calls per sync; Strava allows 200 per 15 min, 2,000 a day
RUN_TYPES = ("Run", "TrailRun", "VirtualRun")


def fetch_details(c, limit=DETAIL_PER_RUN):
    """Calories and climbing for runs not fetched yet, newest first, from each run's detailed
    activity (the summary carries neither for runs). Stops quietly at the rate limit."""
    rows = c.execute(
        "SELECT id FROM api_workout WHERE source='strava' AND sport_name IN (%s) "
        "AND id NOT IN (SELECT workout_id FROM strava_detail) ORDER BY start DESC LIMIT ?"
        % ",".join("?" * len(RUN_TYPES)), (*RUN_TYPES, limit)).fetchall()
    n = 0
    for (wid,) in rows:
        try:
            d = get(f"/activities/{wid.split(':', 1)[1]}")
        except _RateLimitStop:
            print("Strava rate limit reached while fetching run details; the rest wait for the next run.")
            break
        except Exception as ex:
            print(f"run details: {wid} skipped ({ex})")
            continue
        c.execute("INSERT OR REPLACE INTO strava_detail(workout_id,calories,elevation_m,fetched_at) VALUES(?,?,?,?)",
                  (wid, d.get("calories"), d.get("total_elevation_gain"), time.time()))
        c.commit()
        n += 1
    return n


# ---------------- sync ----------------
def sync():
    if not os.path.exists(TOKENS):
        print("Strava not connected; skipping. Run: python strava_sync.py login")
        return
    c = db.connect()
    try:
        after_ts = _watermark(c)

        # Refresh zones on every sync
        try:
            zones_json = _load_zones(c)
        except _RateLimitStop:
            print("Strava rate limit hit while fetching zones; stopping.")
            c.commit()
            return

        if not zones_json:
            zones_json = _latest_zones(c)
        hr_zones = _hr_zones_from_strava(zones_json) if zones_json else []

        counts = {"synced": 0, "zones_api": 0, "zones_streams": 0, "hr_streams": 0}
        try:
            for a in _activities_after(after_ts):
                row = _map_activity(a)
                workout_id = row["id"]
                strava_id = a["id"]
                # One call per activity with a heart-rate sensor: the stream gives the samples
                # (kept for Strain's gaps) and the zones. Fetched before the row is saved, so a
                # rate limit here leaves the watermark where it was and the next run retries.
                t, hr = _fetch_hr_stream(strava_id) if a.get("has_heartrate") else (None, None)
                if hr:
                    t, hr = _clean_stream(t, hr, a.get("elapsed_time"))
                db.upsert(c, "api_workout", row)
                counts["synced"] += 1
                if hr:
                    st = _start_ts(row)
                    if st is not None:
                        _store_hr_stream(c, workout_id, st, t, hr)
                        counts["hr_streams"] += 1
                    if hr_zones:
                        _store_workout_zones(c, workout_id, _zones_from_samples(t, hr, hr_zones), "streams")
                        counts["zones_streams"] += 1
                c.commit()

        except _RateLimitStop:
            print("Strava rate limit reached mid-sync; saving progress.")

        c.commit()
        runs = fetch_details(c)
        print(f"Strava sync complete: {counts['synced']} activities, "
              f"{counts['hr_streams']} with heart rate, {counts['zones_streams']} with zones, "
              f"details for {runs} runs")
    finally:
        c.close()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "sync"
    {"login": login, "sync": sync, "rezone": rezone}.get(cmd, sync)()
