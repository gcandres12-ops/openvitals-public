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
        return {"value": None, "ok": False, "why": "no data yet"}
    return {"value": est["value"], "ok": est["ok"], "why": est["why"], "row": est.get("row"),
            "inputs": est.get("inputs")}


def summary(c, now=None):
    now = now or time.time()
    today = dt.date.fromtimestamp(now)
    out = scores.update(c, days=2, now=now).get(today.isoformat(), {})   # 0.2 s; keeps today current

    sl, rc, st = _dial(out.get("sleep")), _dial(out.get("recovery")), _dial(out.get("strain"))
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
        "streak": streak(c, today),
        "sleep": sl, "recovery": rc, "strain": st,
        "live": {"hr": live.get("hr") if fresh else None, "fresh": fresh},
        "today": {"min": hr[0], "avg": round(hr[1]) if hr[1] else None, "max": hr[2],
                  "minutes": round(hr[3] / 60) if hr[3] else 0},
        "night": dict(night) if night else None,
        "workouts": workouts,
        "battery": bat,
    }


def _has(c, t):
    return c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone() is not None
