#!/usr/bin/env python3
"""Training load from workouts in api_workout (Strava, manual or WHOOP).

Load per session is Strava's Relative Effort (stored in suffer_score). A session without one
gets an estimate: its moving minutes times the median Relative Effort per minute of the same
sport (both measured, not invented); such sessions are counted in `estimated`.

  week_*    this week, Monday to today: load, hours, sessions, per-sport km
  week_avg  mean load of the 4 full weeks before this one (Monday to Sunday)
  weeks     the last 12 weeks, Monday to Sunday

  The ratio alone stays on rolling days, as the method defines it (a calendar week would read
  as "easing off" every Monday):
  acute     sum of the last 7 days' load
  chronic   mean weekly load over the last 28 days (sum / 4)
  ratio     acute / chronic (acute:chronic workload, Gabbett 2016):
            under 0.8 easing off, 0.8-1.3 steady, 1.3-1.5 building fast, over 1.5 spike
"""
import datetime as dt
import json
import statistics

ZONES = [(0.8, "easing", "Easing off"), (1.3, "steady", "Steady"),
         (1.5, "building", "Building fast"), (float("inf"), "spike", "Spike")]


def _day(s):
    return dt.date.fromisoformat(s[:10])


def _moving_s(raw, start, end):
    try:
        m = json.loads(raw or "{}").get("moving_time")
        if m:
            return float(m)
    except ValueError:
        pass
    try:
        a = dt.datetime.fromisoformat(start.replace("Z", "+00:00"))
        b = dt.datetime.fromisoformat(end.replace("Z", "+00:00"))
        return max(0.0, (b - a).total_seconds())
    except (AttributeError, ValueError):
        return 0.0


def summary(c, today=None, weeks=12):
    today = today or dt.date.today()
    rows = [dict(r) for r in c.execute(
        "SELECT start, end, sport_name, suffer_score, distance_m, raw, source FROM api_workout "
        "WHERE start IS NOT NULL ORDER BY start")]
    if not rows:
        return None
    for r in rows:
        r["day"] = _day(r["start"])
        r["mins"] = _moving_s(r["raw"], r["start"], r["end"]) / 60
    per_min = {}
    for r in rows:
        if r["suffer_score"] is not None and r["mins"] > 5:
            per_min.setdefault(r["sport_name"], []).append(r["suffer_score"] / r["mins"])
    rate = {k: statistics.median(v) for k, v in per_min.items() if len(v) >= 3}
    estimated = 0
    for r in rows:
        if r["suffer_score"] is not None:
            r["load"] = float(r["suffer_score"])
        elif r["sport_name"] in rate and r["mins"] > 0:
            r["load"] = rate[r["sport_name"]] * r["mins"]
            estimated += 1
        else:
            r["load"] = 0.0

    def window(days):
        lo = today - dt.timedelta(days=days - 1)
        return [r for r in rows if lo <= r["day"] <= today]

    acute = sum(r["load"] for r in window(7))
    chronic = sum(r["load"] for r in window(28)) / 4
    ratio = acute / chronic if chronic > 0 else None
    zone = next((z for z in ZONES if ratio is not None and ratio < z[0]), None)

    monday = today - dt.timedelta(days=today.weekday())
    wk = []
    for i in range(weeks - 1, -1, -1):
        a = monday - dt.timedelta(weeks=i)
        b = a + dt.timedelta(days=6)
        rs = [r for r in rows if a <= r["day"] <= b]
        by = {}
        for r in rs:
            s = by.setdefault(r["sport_name"], {"load": 0.0, "km": 0.0, "hours": 0.0, "n": 0})
            s["load"] += r["load"]; s["km"] += (r["distance_m"] or 0) / 1000
            s["hours"] += r["mins"] / 60; s["n"] += 1
        wk.append({"week": a.isoformat(), "load": round(sum(r["load"] for r in rs), 1),
                   "hours": round(sum(r["mins"] for r in rs) / 60, 1),
                   "sports": {k: {kk: round(vv, 1) for kk, vv in v.items()} for k, v in by.items()}})

    this_week = [r for r in rows if monday <= r["day"] <= today]
    sport7 = {}
    for r in this_week:
        s = sport7.setdefault(r["sport_name"], {"km": 0.0, "hours": 0.0, "n": 0})
        s["km"] += (r["distance_m"] or 0) / 1000; s["hours"] += r["mins"] / 60; s["n"] += 1
    last = rows[-1]
    return {
        "today": today.isoformat(),
        "acute": round(acute, 1), "chronic": round(chronic, 1),
        "ratio": round(ratio, 2) if ratio is not None else None,
        "zone": zone[1] if zone else None, "zone_label": zone[2] if zone else "Not enough data",
        "week_start": monday.isoformat(),
        "week_load": round(sum(r["load"] for r in this_week), 1),
        "week_avg": round(sum(w["load"] for w in wk[-5:-1]) / 4, 1) if len(wk) >= 5 else None,
        "week_hours": round(sum(r["mins"] for r in this_week) / 60, 1),
        "week_sessions": len(this_week),
        "week_sports": {k: {kk: round(vv, 1) for kk, vv in v.items()} for k, v in sport7.items()},
        "weeks": wk,
        "last": {"start": last["start"], "sport": last["sport_name"],
                 "days_ago": (today - last["day"]).days},
        "estimated": estimated, "sessions": len(rows),
        "sources": sorted({r["source"] or "whoop" for r in rows}),
    }
