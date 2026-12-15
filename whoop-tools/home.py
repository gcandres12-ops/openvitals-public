#!/usr/bin/env python3
"""Home screen data: today's Sleep, Recovery and Strain dials, the data streak, and the
numbers the Home page shows under them. Everything is read or computed from the strap
(scores.py) and the workouts table; nothing here is invented when data is missing:
a dial without a score says why instead."""
import datetime as dt
import json
import time

import db
import scores

GOOD, LOW = 67, 34          # recovery bands, the same as the app's calendar key


def streak(c, today, min_minutes=60):
    """Consecutive days, ending today (or yesterday if today has too little yet), on which the
    strap recorded at least `min_minutes` of heart rate."""
    got = {r[0] for r in c.execute(
        "SELECT date(ts,'unixepoch','localtime') d FROM ble_hr GROUP BY d HAVING COUNT(*) >= ?",
        (min_minutes * 60,))}
    d = today if today.isoformat() in got else today - dt.timedelta(days=1)
    n = 0
    while d.isoformat() in got:
        n += 1
        d -= dt.timedelta(days=1)
    return n


def _dial(est):
    if not est:
        return {"value": None, "ok": False, "why": "No data yet"}
    return {"value": est["value"], "ok": est["ok"], "why": est["why"], "row": est.get("row"),
            "inputs": est.get("inputs")}


def _name(c):
    r = c.execute("SELECT value FROM api_profile WHERE key='first_name'").fetchone()
    return r[0] if r and r[0] else None


def summary(c, now=None):
    now = now or time.time()
    today = dt.date.fromtimestamp(now)
    out = scores.update(c, days=2, now=now).get(today.isoformat(), {})   # 0.2 s; keeps today current

    sl, rc, st = _dial(out.get("sleep")), _dial(out.get("recovery")), _dial(out.get("strain"))
    start = scores.first_day(c)
    if start and today.isoformat() < start:
        # the strap first read too late today for the day to be covered: scores start tomorrow
        for d in (sl, rc, st):
            if d["value"] is None:
                d["why"] = "Starts tomorrow, your first full day worn"
    vit = vitals(c, today, (rc.get("row") or {}), (sl.get("row") or {}))
    vit["calories"] = calories(c, st.get("row") or {}, st.get("inputs") or {})
    if sl.get("row"):
        r = sl["row"]
        sl.update(asleep_ms=(r.get("total_in_bed_ms") or 0) - (r.get("total_awake_ms") or 0),
                  need_ms=r.get("need_ms"), start=r.get("start"), end=r.get("end"),
                  disturbances=r.get("disturbances"), efficiency=r.get("sleep_efficiency"))
    if rc["value"] is not None:
        rc["zone"] = "good" if rc["value"] >= GOOD else "low" if rc["value"] < LOW else "fair"
    st["ongoing"] = bool((st.get("inputs") or {}).get("ongoing"))
    for d in (sl, rc, st):
        d.pop("row", None); d.pop("inputs", None)

    live = db.get_state(c, "live_hr_now")
    try:
        live = json.loads(live) if live else {}
    except ValueError:
        live = {}
    fresh = live.get("hr") is not None and now - (live.get("ts") or 0) < 8

    night = c.execute("SELECT date, asleep_s, rhr, hrv, headline, detail FROM sleep_night "
                      "ORDER BY date DESC LIMIT 1").fetchone() if _has(c, "sleep_night") else None
    since = dt.datetime.combine(today, dt.time()).timestamp()
    hr = c.execute("SELECT MIN(hr), AVG(hr), MAX(hr), COUNT(*) FROM ble_hr WHERE ts >= ? AND hr > 0",
                   (since,)).fetchone()
    workouts = [dict(r) for r in c.execute(
        "SELECT id, start, end, sport_name, distance_m, kilojoule, suffer_score, source, notes "
        "FROM api_workout ORDER BY start DESC LIMIT 3")]
    bat = db.get_state(c, "battery_now")
    try:
        bat = json.loads(bat).get("soc") if bat else None
    except ValueError:
        bat = None
    return {
        "date": today.isoformat(),
        "name": _name(c),                                    # for "Good afternoon, <name>"
        "streak": streak(c, today),
        "sleep": sl, "recovery": rc, "strain": st,
        "live": {"hr": live.get("hr") if fresh else None, "fresh": fresh},
        "today": {"min": hr[0], "avg": round(hr[1]) if hr[1] else None, "max": hr[2],
                  "minutes": round(hr[3] / 60) if hr[3] else 0},
        "night": dict(night) if night else None,
        "workouts": workouts,
        "today_workouts": today_workouts(c, today, now),
        "vitals": vit,
        "battery": bat,
        "body_age": body_age(c, now),
    }


def body_age(c, now):
    """bodyage.get() (cached 30 min), or None if it fails: Home must still load."""
    try:
        import bodyage
        out = dict(bodyage.get(c, now))
        out.pop("_at", None); out.pop("_in", None)
        return out
    except Exception as ex:
        print("body age error:", ex)
        return None


def vitals(c, today, rec_row, sleep_row):
    """Last night's vitals with your usual beside them. A vital the strap can't give says why."""
    import learn
    try:
        u = learn.usual(c, today.isoformat())
    except Exception:
        u = {}
    skin = None
    if _has(c, "skin_night"):
        import signals
        r = c.execute("SELECT date, temp_raw, dev_c, status, nights FROM skin_night ORDER BY date DESC LIMIT 1").fetchone()
        if r:
            t = signals.approx_c(r["temp_raw"])
            skin = {"date": r["date"], "dev_c": None if r["dev_c"] is None else round(r["dev_c"], 1),
                    "temp_c": None if t is None else round(t, 1), "status": r["status"], "nights": r["nights"]}
    return {
        "rhr": {"value": rec_row.get("resting_hr"), "usual": u.get("rhr")},
        "hrv": {"value": rec_row.get("hrv_rmssd_ms"), "usual": u.get("hrv")},
        "resp_rate": {"value": sleep_row.get("resp_rate"),
                      "why": None if sleep_row.get("resp_rate") is not None else
                      "Last night's beat timing didn't pass the breathing check" if sleep_row else "No night recorded"},
        "skin_temp": skin,
        "usual_nights": u.get("nights"),
    }


def calories(c, strain_row, inputs=None):
    """Energy burned today so far (energy.py, kcal), or why not. `setup` when it waits only on
    your body data, which the app can ask for. The body data itself never leaves the Mac.
    While the day is going, the running total so far (the day's score waits for its end; the
    tile does not)."""
    import energy
    body, missing = energy.profile(c)
    kj = strain_row.get("kilojoule")
    if missing:
        return {"value": None, "setup": True, "why": "Add your body data to estimate it"}
    e = (inputs or {}).get("energy") or {}
    act = e.get("active_kcal")
    if kj is None and (inputs or {}).get("ongoing") and e.get("kcal") is not None:
        return {"value": round(e["kcal"]), "active": act, "setup": False, "why": None, "so_far": True}
    if kj is None:
        return {"value": None, "setup": False, "why": strain_row.get("energy_why") or "Not enough worn time today yet"}
    return {"value": round(kj / energy.KJ_PER_KCAL), "active": act, "setup": False, "why": None}


def today_workouts(c, today, now):
    """Today's workouts, each with the strain built up during it (scores.workout_strain)."""
    a = dt.datetime.combine(today, dt.time()).timestamp()
    out = []
    for r in c.execute("SELECT id, start, end, sport_name, distance_m, source, raw FROM api_workout "
                       "WHERE start >= ? ORDER BY start", (dt.datetime.fromtimestamp(a - 86400, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S"),)):
        try:
            s = dt.datetime.fromisoformat(r["start"].replace("Z", "+00:00"))
            e = dt.datetime.fromisoformat(r["end"].replace("Z", "+00:00")) if r["end"] else None
        except (ValueError, AttributeError):
            continue
        if s.tzinfo is None:
            s = s.replace(tzinfo=dt.timezone.utc)
        if e is not None and e.tzinfo is None:
            e = e.replace(tzinfo=dt.timezone.utc)
        if s.astimezone().date() != today:
            continue
        try:
            name = (json.loads(r["raw"] or "{}") or {}).get("name")
        except ValueError:
            name = None
        ws = scores.workout_strain(c, s.timestamp(), e.timestamp(), now) if e else None
        out.append({"id": r["id"], "start": r["start"], "end": r["end"], "sport_name": r["sport_name"],
                    "name": name, "distance_m": r["distance_m"], "source": r["source"],
                    "secs": int((e - s).total_seconds()) if e else None, **(ws or {"strain": None})})
    return out


def _has(c, t):
    return c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone() is not None
