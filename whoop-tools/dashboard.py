#!/usr/bin/env python3
"""Localhost dashboard for your WHOOP data. Run: python dashboard.py -> http://localhost:8787

The front end lives in static/ (index.html, app.css, app.js, vendored Chart.js) and
works fully offline. This file only serves it plus two JSON endpoints.
"""
import json, time, os, sys, subprocess, threading, uuid
import config
import datetime as dt
from flask import Flask, jsonify, request, send_from_directory
import alerts, db, energy, learn, metrics, scores, sleep, stress

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
app = Flask(__name__, static_folder=STATIC, static_url_path="/static")

HISTORY = 400  # ~13 months; the client filters by range
# Folder holding collector.py + .env + .tokens.json (defaults to this one).
WHOOP_HOME = os.environ.get("WHOOP_HOME") or HERE
DEMO = "demo" in os.path.basename(db.DB_PATH)


def rows(c, q, *a):
    return [dict(r) for r in c.execute(q, a).fetchall()]


def _has(c, t):
    return c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone() is not None


def _safe(fn, c):
    """A new section failing must not take the whole summary down."""
    try:
        return fn(c)
    except Exception as ex:          # noqa: BLE001
        print(f"{fn.__module__}.{fn.__name__} error:", ex)
        return None


def _clean(s):
    return (s or "").replace("\x00", "").strip()


@app.route("/api/summary")
def summary():
    c = db.connect()
    try:
        workouts = rows(c, f"SELECT id,start,end,sport_name,strain,avg_hr,max_hr,kilojoule,ROUND({db.WORKOUT_KCAL_SQL}) AS kcal,"
                           "distance_m,zone_raw,source,suffer_score,notes "
                           "FROM api_workout ORDER BY start DESC LIMIT ?", HISTORY)
        # attach WHOOP-format zones and Strava per-workout zone seconds
        wz_rows = c.execute("SELECT workout_id, zone, seconds, method FROM workout_zones").fetchall()
        wz_map = {}
        for wz in wz_rows:
            wid = wz["workout_id"]
            wz_map.setdefault(wid, {})[wz["zone"]] = {"seconds": wz["seconds"], "method": wz["method"]}
        # latest Strava HR zone thresholds for the UI
        zr = c.execute("SELECT raw FROM zones WHERE source='strava' ORDER BY fetched_at DESC LIMIT 1").fetchone()
        strava_zones = None
        if zr:
            try:
                raw_z = json.loads(zr[0])
                strava_zones = raw_z.get("heart_rate", {}).get("zones", [])
            except (ValueError, TypeError):
                pass
        for w in workouts:
            try:
                w["zones"] = json.loads(w.pop("zone_raw") or "null")
            except ValueError:
                w["zones"] = None
            w["workout_zones"] = wz_map.get(w["id"])
        profile = {r["key"]: r["value"] for r in c.execute("SELECT key,value FROM api_profile")}
        # Newest first by arrival, not by rtc: rtc is the firmware's tick counter and restarts
        # when the strap reboots, so after a reboot the newest lines carry the smallest numbers.
        logs = []
        if _has(c, "device_logs"):
            logs = rows(c, "SELECT rtc,subsystem,message FROM device_logs ORDER BY rowid DESC LIMIT 60")
            for l in logs:
                l["message"] = _clean(l["message"])
        soc = []
        if _has(c, "device_soc"):
            db.add_columns(c, [("device_soc", "seen", "REAL")])      # a database decode.py hasn't touched since
            soc = rows(c, "SELECT rtc,soc_pct FROM device_soc ORDER BY COALESCE(seen, 0), rtc")
        last_ble = db.get_state(c, "last_ble_sync")
        try:
            ble_ts = float(last_ble) if last_ble else None
        except ValueError:
            ble_ts = None
        # "Today" = strap data since local midnight. The WHOOP cloud tables are the archive.
        midnight, tomorrow = metrics.day_bounds(0)
        today_hr = rows(c, "SELECT ts,hr,rr_ms FROM ble_hr WHERE ts >= ? AND hr > 0 ORDER BY ts", midnight)
        stats = metrics.day_stats(c, midnight, tomorrow, learn.high_hr(c)) or {}
        arch = c.execute("SELECT MIN(created_at) a, MAX(created_at) b FROM api_recovery").fetchone()
        feel = c.execute("SELECT feel FROM daily_night WHERE date=?", (time.strftime("%Y-%m-%d"),)).fetchone()
        return jsonify({
            "today_hr": today_hr,
            "strava": _strava_status(c),
            # a workout's own heart rate (Strava) where the strap recorded nothing: the strap off
            "today_ext_hr": [{"ts": t, "hr": h} for t, h in scores.ext_fill(c, midnight, tomorrow)],
            # same numbers the Telegram message uses (metrics.py), so the two never disagree
            "today": {k: stats.get(k) for k in ("rmssd", "n_rr", "resting", "high_s", "recorded_s")},
            "battery": metrics.battery(c),
            "pack_battery": metrics.pack_battery(c),
            "personal": dict(learn.summary(c), text=learn.learned_text(c).replace("• ", "").split("\n"),
                             feel=learn.FEEL_WORD.get(feel["feel"]) if feel and feel["feel"] else None),
            "archive": {"start": arch["a"], "end": arch["b"]},
            "nights": sleep.recent(c, 30),               # how you slept (sleep.py), newest first
            "profile": {"first_name": profile.get("first_name")},
            "recovery": rows(c, "SELECT created_at,recovery_score,hrv_rmssd_ms,resting_hr,spo2,skin_temp_c "
                                 "FROM api_recovery WHERE recovery_score IS NOT NULL "
                                 "ORDER BY created_at DESC LIMIT ?", HISTORY),
            "sleep": rows(c, "SELECT start,end,sleep_perf,sleep_efficiency,sleep_consistency,resp_rate,"
                             "total_in_bed_ms,total_rem_ms,total_sws_ms,total_light_ms,total_awake_ms,disturbances "
                             "FROM api_sleep WHERE COALESCE(nap,0)=0 AND total_in_bed_ms IS NOT NULL "
                             "ORDER BY start DESC LIMIT ?", HISTORY),
            "cycle": rows(c, "SELECT start,end,strain,avg_hr,max_hr,kilojoule FROM api_cycle "
                             "WHERE strain IS NOT NULL ORDER BY start DESC LIMIT ?", HISTORY),
            "workout": workouts,
            "strava_zones": strava_zones,
            # strap estimates of the same scores (scores.py), only the ones that passed their checks
            "estimates": scores.for_app(c),
            # stress monitor (stress.py): today's 5-minute series, the reading now, the baseline used
            "stress": _safe(stress.for_app, c),
            # health alerts that are on (alerts.py): sustained changes against your usual
            "alerts": _safe(alerts.active, c) or [],
            "live_hr": rows(c, "SELECT ts,hr FROM ble_hr ORDER BY ts DESC LIMIT 600"),
            "soc": soc,
            "coverage": metrics.coverage_days(c, 7),     # how much of each day has heart rate, and why not
            "logs": logs,
            "sync": {"ble": ble_ts, "api": db.get_state(c, "api_since")},
            "demo": DEMO,
            "counts": {t: c.execute(f"SELECT COUNT(*) n FROM {t}").fetchone()["n"]
                       for t in ("api_recovery", "api_sleep", "api_cycle", "api_workout", "ble_hr", "ble_raw")},
        })
    finally:
        c.close()


@app.route("/api/home")
def home_screen():
    import home
    c = db.connect()
    try:
        return jsonify(home.summary(c))
    finally:
        c.close()


@app.route("/api/insights")
def insights_screen():
    import insights
    c = db.connect()
    try:
        return jsonify(insights.summary(c))
    finally:
        c.close()


@app.route("/api/training")
def training_load():
    import readiness, training
    c = db.connect()
    try:
        return jsonify({"load": _safe(training.summary, c), "readiness": _safe(readiness.evaluate, c)})
    finally:
        c.close()


@app.route("/api/live")
def live():
    c = db.connect()
    try:
        r = c.execute("SELECT value FROM sync_state WHERE key='live_hr_now'").fetchone()
        try:
            cur = json.loads(r["value"]) if r and r["value"] else {}
        except ValueError:
            cur = {}
        if not isinstance(cur, dict):
            cur = {}
        ts = cur.get("ts")
        fresh = cur.get("hr") is not None and ts is not None and (time.time() - ts < 8)
        recent = rows(c, "SELECT ts,hr FROM ble_hr ORDER BY ts DESC LIMIT 120")
        return jsonify({"live": fresh, "hr": cur.get("hr"), "rr_ms": cur.get("rr_ms") or [],
                        "ts": ts,
                        "age": round(time.time() - ts, 1) if ts is not None else None,
                        "recent": list(reversed(recent))})
    finally:
        c.close()


# ───────── Resync: run one collector cycle (strap drain + live HR + WHOOP API + decode + backup) ─────────
SYNC = {"running": False, "started": None, "finished": None, "ok": None, "log": []}
_sync_lock = threading.Lock()


def _run_sync():
    env = dict(os.environ, WHOOP_DB=db.DB_PATH, PYTHONUNBUFFERED="1")
    p = None
    try:
        p = subprocess.Popen([sys.executable, "collector.py", "--live", "15"], cwd=WHOOP_HOME, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in p.stdout:
            line = line.strip()
            if line:
                with _sync_lock:
                    SYNC["log"] = (SYNC["log"] + [line])[-40:]
        ok = p.wait(timeout=600) == 0
        with _sync_lock:
            SYNC["ok"] = ok
    except subprocess.TimeoutExpired:
        if p:
            p.kill()
            p.wait()
        with _sync_lock:
            SYNC["log"] = (SYNC["log"] + ["error: sync timed out"])[-40:]
            SYNC["ok"] = False
    except Exception as ex:  # noqa: BLE001 - surface anything to the UI
        with _sync_lock:
            SYNC["log"] = (SYNC["log"] + [f"error: {ex}"])[-40:]
            SYNC["ok"] = False
    finally:
        with _sync_lock:
            SYNC["running"] = False
            SYNC["finished"] = time.time()


# ───────── Resync asked for from the phone site ─────────
# The phone can't reach the strap. Its Resync button leaves a request in D1 (meta "sync_request");
# this checks for one every CLOUD_POLL_S, runs the same resync as the button here, pushes the new
# data to D1 and answers in meta "sync_result" with the request's id (see cloudResync in the worker).
CLOUD_POLL_S = 20
CLOUD_REQ_MAX_AGE_S = 10 * 60          # older requests were given up on by the phone


def _cloud_meta(d1, key, value=None):
    if value is not None:
        v = json.dumps(value).replace("'", "''")
        d1.q(f"INSERT OR REPLACE INTO meta (key, value) VALUES ('{key}', '{v}')")
        return None
    r = d1.q(f"SELECT value FROM meta WHERE key = '{key}'")
    rows = (r.get("result") or [{}])[0].get("results") or []
    try:
        return json.loads(rows[0]["value"]) if rows and rows[0].get("value") else None
    except ValueError:
        return None


def cloud_resync_once(d1, run_sync=None, push=None, now=None):
    """Handle one phone request if there is a new one. Returns its id, or None."""
    now = now or time.time()
    ask = _cloud_meta(d1, "sync_request")
    if not ask or not ask.get("id"):
        return None
    c = db.connect()
    try:
        if db.get_state(c, "cloud_resync_done") == ask["id"]:
            return None
        db.set_state(c, "cloud_resync_done", ask["id"]); c.commit()   # never run one request twice
    finally:
        c.close()
    if now - ask.get("ts", 0) / 1000 > CLOUD_REQ_MAX_AGE_S:
        return None
    _cloud_meta(d1, "sync_result", {"id": None, "picked": ask["id"]})
    ok, log = (run_sync or _local_resync)()
    pushed = (push or _push_to_cloud)()
    if not pushed:
        ok, log = False, log + ["The strap was read, but sending to the phone failed."]
    _cloud_meta(d1, "sync_result", {"id": ask["id"], "ok": ok, "log": phone_log(log), "finished": time.time()})
    return ask["id"]


def phone_log(log):
    """The resync log in a few plain lines for the phone: what happened to the strap and Strava,
    and any error. Nothing else leaves the Mac (no file paths, no firmware counters)."""
    import re
    out = []
    for line in log:
        m = re.search(r"drained (\d+)", line)
        if m:
            out.append(f"Strap read: {m.group(1)} stored records.")
        elif "held by daemon" in line:
            out.append("Strap read by the always-on reader.")
        elif "not in range" in line or "not reachable" in line:
            out.append("Strap not in range of the Mac.")
        elif line.startswith("Strava sync complete"):
            out.append("Strava checked.")             # its count is the recent window, not new ones
        elif line.lower().startswith("error") or "failed" in line.lower():
            out.append(re.sub(r"(/[^\s/]+)+/?", "…", line)[:160])
    return list(dict.fromkeys(out))[-6:]


def _strava_status(c):
    """When Strava was last checked and when the next check is due, for the Activity page."""
    if not os.path.exists(os.path.join(WHOOP_HOME, ".strava_tokens.json")):
        return None
    last = float(db.get_state(c, "strava_checked_at") or 0)
    return {"checked": last or None, "next": last + config.STRAVA_EVERY, "ok": db.get_state(c, "strava_ok") != "0"}


def _local_resync():
    """The same resync as this dashboard's button; waits for one already running."""
    with _sync_lock:
        start = not SYNC["running"]
        if start:
            SYNC.update(running=True, started=time.time(), finished=None, ok=None, log=[])
    if start:
        _run_sync()
    while True:
        with _sync_lock:
            if not SYNC["running"]:
                return bool(SYNC["ok"]), list(SYNC["log"])
        time.sleep(1)


def _push_to_cloud():
    env = dict(os.environ, WHOOP_DB=db.DB_PATH, PYTHONUNBUFFERED="1")
    try:
        return subprocess.run([sys.executable, "cloud_sync.py"], cwd=WHOOP_HOME, env=env,
                              capture_output=True, text=True, timeout=300).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def _cloud_resync_watch():
    import cloud_sync
    d1 = None
    while True:
        try:
            if d1 is None:
                e = cloud_sync.env()
                if not e.get("CF_API_TOKEN") or not e.get("CF_D1_DATABASE_ID"):
                    return                                   # no phone site set up
                d1 = cloud_sync.D1(e["CF_API_TOKEN"], e.get("CF_ACCOUNT_ID") or cloud_sync.discover_account(e["CF_API_TOKEN"]),
                                   e["CF_D1_DATABASE_ID"])
            cloud_resync_once(d1)
        except Exception as ex:  # noqa: BLE001 - offline, D1 limit…: try again later
            print(f"phone resync check: {ex}", file=sys.stderr)
            time.sleep(120)
        time.sleep(CLOUD_POLL_S)


@app.route("/api/sync", methods=["GET", "POST"])
def resync():
    if request.method == "POST":
        # Custom header = browsers must preflight, so other sites can't trigger this.
        if request.headers.get("X-Vitals") != "1":
            return jsonify({"error": "missing header"}), 403
        if DEMO:
            return jsonify({"error": "Demo database: syncing is disabled so real data never lands in it."}), 409
        with _sync_lock:
            if SYNC["running"]:
                return jsonify(dict(SYNC, log=list(SYNC["log"]))), 409
            SYNC.update(running=True, started=time.time(), finished=None, ok=None, log=[])
        threading.Thread(target=_run_sync, daemon=True).start()
    with _sync_lock:
        return jsonify(dict(SYNC, log=list(SYNC["log"])))


@app.route("/api/workout_hr")
def workout_hr():
    """Heart rate during one workout, for its graph: the strap (ble_hr) and the workout's own
    (Strava, ext_hr), each one point per 10 s (the average), from ?start= to ?end= (ISO times),
    with a minute either side. The phone site answers the same from its copy (worker)."""
    try:
        a = dt.datetime.fromisoformat(request.args["start"].replace("Z", "+00:00")).timestamp() - 60
        b = dt.datetime.fromisoformat(request.args["end"].replace("Z", "+00:00")).timestamp() + 60
    except (KeyError, ValueError):
        return jsonify({"error": "start and end (ISO times) are required"}), 400
    if b <= a or b - a > 12 * 3600:
        return jsonify({"error": "a workout is at most 12 hours"}), 400
    c = db.connect()
    try:
        q = ("SELECT CAST(ts / 10 AS INTEGER) * 10, CAST(ROUND(AVG(hr)) AS INTEGER) FROM {t} "
             "WHERE ts >= ? AND ts < ? AND hr > 0 GROUP BY CAST(ts / 10 AS INTEGER) ORDER BY 1")
        strap = [list(r) for r in c.execute(q.format(t="ble_hr"), (a, b))]
        ext = [list(r) for r in c.execute(q.format(t="ext_hr"), (a, b))] if c.execute(
            "SELECT 1 FROM sqlite_master WHERE name='ext_hr'").fetchone() else []
        return jsonify({"strap": strap, "ext": ext})
    finally:
        c.close()


@app.route("/api/feel", methods=["POST"])
def feel():
    """Record how you feel today (good / ok / rough); learn.py tunes its calls to these answers."""
    if request.headers.get("X-Vitals") != "1":
        return jsonify({"error": "missing header"}), 403
    body = request.get_json(silent=True)
    word = body.get("feel") if isinstance(body, dict) else None
    if word not in learn.FEEL:
        return jsonify({"error": "feel must be good, ok or rough"}), 400
    if DEMO:
        return jsonify({"error": "Demo database: nothing is recorded."}), 409
    c = db.connect()
    try:
        learn.record_feel(c, word)
        return jsonify({"feel": word, "thresholds": learn.thresholds(c)})
    finally:
        c.close()


def _parse_workout_body(body):
    """Validate and parse a manual workout POST/PUT body. Returns (row dict, error str)."""
    if not isinstance(body, dict):
        return None, "request body must be a JSON object"
    sport_raw = (body.get("sport") or "").strip().lower()
    if sport_raw not in ("swim", "swimming", "gym", "strength"):
        return None, "sport must be 'swim' or 'gym'"
    sport_name = "swimming" if sport_raw in ("swim", "swimming") else "strength"

    date_s = (body.get("date") or "").strip()
    time_s = (body.get("start_time") or "").strip()
    if not date_s:
        return None, "date is required (YYYY-MM-DD)"
    try:
        date_obj = dt.date.fromisoformat(date_s)
    except ValueError:
        return None, f"invalid date: {date_s!r}"
    if date_obj > dt.date.today():
        return None, "date cannot be in the future"

    if not time_s:
        return None, "start_time is required (HH:MM)"
    try:
        time_obj = dt.time.fromisoformat(time_s)
    except ValueError:
        return None, f"invalid start_time: {time_s!r}"

    # the time you type is your local time (the app shows times in it), stored as UTC
    start = dt.datetime.combine(date_obj, time_obj).astimezone().astimezone(dt.timezone.utc)

    dur_s = (body.get("duration") or "").strip()
    if not dur_s:
        return None, "duration is required (H:MM)"
    try:
        parts = dur_s.split(":")
        if len(parts) == 2:
            dur_secs = int(parts[0]) * 3600 + int(parts[1]) * 60
        elif len(parts) == 3:
            dur_secs = int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
        else:
            raise ValueError("bad format")
        if dur_secs <= 0:
            raise ValueError("zero duration")
    except (ValueError, IndexError):
        return None, f"invalid duration: {dur_s!r} — use H:MM"

    end = start + dt.timedelta(seconds=dur_secs)

    distance_m = None
    if sport_name == "swimming":
        dist_raw = body.get("distance_km")
        if dist_raw is None or str(dist_raw).strip() == "":
            return None, "distance_km is required for swim"
        try:
            dist_km = float(dist_raw)
            if dist_km <= 0:
                raise ValueError("non-positive")
            distance_m = dist_km * 1000
        except (ValueError, TypeError):
            return None, f"invalid distance_km: {dist_raw!r}"

    avg_hr = None
    if body.get("avg_hr") not in (None, ""):
        try:
            avg_hr = float(body["avg_hr"])
            if avg_hr <= 0:
                raise ValueError("non-positive")
        except (ValueError, TypeError):
            return None, f"invalid avg_hr: {body['avg_hr']!r}"

    notes = (body.get("notes") or "").strip()[:500]

    row = {
        "start": start.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "end": end.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "sport_name": sport_name,
        "score_state": "SCORED",
        "strain": None,
        "avg_hr": avg_hr,
        "max_hr": None,
        "kilojoule": None,
        "distance_m": distance_m,
        "zone_raw": json.dumps({}),
        "source": "manual",
        "suffer_score": None,
        "raw": json.dumps(body),
        "notes": notes or None,
    }
    return row, None


def _check_swim_overlap(c, start, end, exclude_id=None):
    """Return a warning string if a Strava swim overlaps with start..end, else None."""
    q = ("SELECT id, start, end FROM api_workout WHERE sport_name='swimming' "
         "AND source='strava' AND start < ? AND end > ?")
    args = [end, start]
    if exclude_id:
        q += " AND id != ?"
        args.append(exclude_id)
    r = c.execute(q, args).fetchone()
    if r:
        return f"Strava swim at {r['start']} overlaps this entry"
    return None


@app.route("/api/workout", methods=["POST"])
def add_workout():
    """Add a manual workout entry."""
    if request.headers.get("X-Vitals") != "1":
        return jsonify({"error": "missing header"}), 403
    if DEMO:
        return jsonify({"error": "Demo database: manual entry is disabled."}), 409
    body = request.get_json(silent=True)
    row, err = _parse_workout_body(body)
    if err:
        return jsonify({"error": err}), 400
    row["id"] = f"manual:{uuid.uuid4()}"
    c = db.connect()
    try:
        warn = None
        if row["sport_name"] == "swimming":
            warn = _check_swim_overlap(c, row["start"], row["end"])
        db.upsert(c, "api_workout", row)
        c.commit()
        try:                       # heart rate, strain, calories and zones from the strap
            scores.fill_manual(c, row["id"])
            c.commit()
        except Exception as ex:
            print("manual workout fill failed:", ex, flush=True)
        return jsonify({"id": row["id"], "warning": warn}), 201
    finally:
        c.close()


@app.route("/api/workout/<path:workout_id>", methods=["PUT"])
def edit_workout(workout_id):
    """Edit a manual workout entry."""
    if request.headers.get("X-Vitals") != "1":
        return jsonify({"error": "missing header"}), 403
    if DEMO:
        return jsonify({"error": "Demo database: editing is disabled."}), 409
    if not workout_id.startswith("manual:"):
        return jsonify({"error": "Only manual entries can be edited."}), 403
    body = request.get_json(silent=True)
    row, err = _parse_workout_body(body)
    if err:
        return jsonify({"error": err}), 400
    row["id"] = workout_id
    c = db.connect()
    try:
        existing = c.execute("SELECT id FROM api_workout WHERE id=?", (workout_id,)).fetchone()
        if not existing:
            return jsonify({"error": "not found"}), 404
        warn = None
        if row["sport_name"] == "swimming":
            warn = _check_swim_overlap(c, row["start"], row["end"], exclude_id=workout_id)
        db.upsert(c, "api_workout", row)
        c.commit()
        try:                       # heart rate, strain, calories and zones from the strap
            scores.fill_manual(c, workout_id)
            c.commit()
        except Exception as ex:
            print("manual workout fill failed:", ex, flush=True)
        return jsonify({"id": workout_id, "warning": warn})
    finally:
        c.close()


@app.route("/api/workout/<path:workout_id>", methods=["DELETE"])
def delete_workout(workout_id):
    """Delete a manual workout entry."""
    if request.headers.get("X-Vitals") != "1":
        return jsonify({"error": "missing header"}), 403
    if DEMO:
        return jsonify({"error": "Demo database: deletion is disabled."}), 409
    if not workout_id.startswith("manual:"):
        return jsonify({"error": "Only manual entries can be deleted."}), 403
    c = db.connect()
    try:
        c.execute("DELETE FROM api_workout WHERE id=?", (workout_id,))
        c.execute("DELETE FROM workout_zones WHERE workout_id=?", (workout_id,))
        c.commit()
        return jsonify({"deleted": workout_id})
    finally:
        c.close()


@app.route("/api/body", methods=["GET", "POST"])
def body():
    """Your body data for the calorie estimate (energy.py): sex, weight_kg, height_cm, birth_year.
    Stored here only (cloud_sync sends just the first name). GET reads it back for Profile."""
    if request.headers.get("X-Vitals") != "1":           # only the app's own page, not a cross-site form
        return jsonify({"error": "forbidden"}), 403
    c = db.connect()
    if request.method == "GET":
        try:
            rows = {r[0]: r[1] for r in c.execute(
                f"SELECT key, value FROM api_profile WHERE key IN ({','.join('?' * len(energy.FIELDS))})",
                tuple(energy.FIELDS))}
            out = {}
            for k in energy.FIELDS:
                try:
                    v = energy._clean(k, rows[k])
                    out[k] = v if k == "sex" else float(v)
                except (KeyError, ValueError, TypeError):
                    out[k] = None
            out["age"] = dt.date.today().year - int(out["birth_year"]) if out["birth_year"] else None
            out["missing"] = [k for k in energy.FIELDS if out[k] is None]
            r = c.execute("SELECT value FROM api_profile WHERE key='first_name'").fetchone()
            out["first_name"] = r[0] if r else None
            return jsonify(out)
        finally:
            c.close()
    data = request.get_json(silent=True) or {}
    try:
        if "first_name" in data:                         # the name in the greeting; sent to the phone site
            name = " ".join(str(data["first_name"] or "").split())[:40]
            if any(ord(ch) < 32 for ch in name):
                return jsonify({"error": "first_name has characters that can't be shown"}), 400
            if name:
                c.execute("INSERT OR REPLACE INTO api_profile(key, value) VALUES('first_name', ?)", (name,))
            else:
                c.execute("DELETE FROM api_profile WHERE key='first_name'")
            c.commit()
        for k in ("sex", "weight_kg", "height_cm", "birth_year"):
            if k in data and str(data[k]).strip():
                try:
                    energy.set_profile(c, k, data[k])
                except ValueError as ex:
                    return jsonify({"error": str(ex)}), 400
        _, missing = energy.profile(c)
        return jsonify({"ok": not missing, "missing": missing})
    finally:
        c.close()


@app.route("/api/alarm", methods=["GET", "POST"])
def alarm_api():
    """Silent alarm. GET: the alarm and whether the strap holds it.
    POST {"time": "07:00", "daily": true} sets it; {"off": true} turns it off.
    The daemon (which holds the strap) puts it on the strap within a few seconds."""
    import alarm, collector
    c = db.connect()
    try:
        if request.method == "POST":
            if request.headers.get("X-Vitals") != "1":
                return jsonify({"error": "missing header"}), 403
            if DEMO:
                return jsonify({"error": "Demo database: the alarm is disabled."}), 409
            body = request.get_json(silent=True)
            if not isinstance(body, dict):
                body = {}
            try:
                if body.get("off"):
                    alarm.turn_off(c)
                else:
                    alarm.set_alarm(c, body.get("time", ""), daily=bool(body.get("daily", True)))
            except ValueError as ex:
                return jsonify({"error": str(ex)}), 400
            end = time.time() + 6                    # give the daemon a moment to put it on the strap
            while collector.lock_holder() and alarm.due_for_sync(c) and time.time() < end:
                time.sleep(0.3)
        return jsonify(dict(alarm.status(c), daemon=bool(collector.lock_holder())))
    finally:
        c.close()


@app.route("/api/buzz", methods=["POST"])
def buzz_api():
    """Vibrate the strap once (a test). Runs through the daemon, which holds the strap."""
    import alarm, collector
    if request.headers.get("X-Vitals") != "1":
        return jsonify({"error": "missing header"}), 403
    if DEMO:
        return jsonify({"error": "Demo database: no strap."}), 409
    if not collector.lock_holder():
        return jsonify({"error": "The strap service is not running, so nothing can reach the strap."}), 409
    c = db.connect()
    try:
        r = alarm.wait(c, alarm.request(c, "buzz", {"pattern": 2, "loops": 1}), timeout=8)
        st = r["status"] if r else "unknown"
        return jsonify({"status": st}), 200 if st == "done" else 504
    finally:
        c.close()


@app.route("/static/chart.js")
def chartjs():  # kept for any old bookmarks/pages
    return send_from_directory(STATIC, "chart.umd.js", mimetype="application/javascript")


@app.route("/")
def index():
    # never cached: the page names its scripts and styles with ?v=N, so a fresh page always
    # loads the current ones (a cached page kept showing the old look after an update)
    r = send_from_directory(STATIC, "index.html")
    r.headers["Cache-Control"] = "no-store"
    return r


def _code_watch():
    """Restart on a code update (launchd's KeepAlive starts it again), so the dashboard never
    serves data with an older module's columns."""
    seen = config.code_mtime()
    while True:
        time.sleep(10)
        if config.code_mtime() > seen + 1:
            time.sleep(2)                 # let a multi-file update finish writing
            print("code changed on disk: restarting")
            os._exit(3)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8787))
    print(f"Dashboard: http://localhost:{port}")
    if not DEMO:
        threading.Thread(target=_cloud_resync_watch, daemon=True).start()
        threading.Thread(target=_code_watch, daemon=True).start()
    app.run(host="127.0.0.1", port=port, debug=False)
