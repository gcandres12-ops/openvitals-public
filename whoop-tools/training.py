#!/usr/bin/env python3
"""Training load from workouts in api_workout (Strava, manual or WHOOP).

Load per session is Strava's Relative Effort (stored in suffer_score). A session without one
gets an estimate: its moving minutes times the median Relative Effort per minute of the same
sport (both measured, not invented); such sessions are counted in `estimated`.

  week_*    this week, Monday to today: load, hours, sessions, per-sport km
  week_avg  mean load of the 4 full weeks before this one (Monday to Sunday)
  weeks     the last 12 weeks, Monday to Sunday

  fitness   42-day exponentially weighted daily load (CTL in TrainingPeaks' terms)
  fatigue   7-day exponentially weighted daily load (ATL)
  form      fitness minus fatigue as of yesterday (TSB), so today's training doesn't move it until tomorrow.
            The scale is Relative Effort, not TSS, so the numbers aren't comparable with TrainingPeaks'.
  groups    sports folded into running, cycling, swimming, gym and other, per week and this week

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

FORM = [(-30, "risk", "High risk"), (-10, "optimal", "Building"), (5, "neutral", "Neutral"),
        (25, "fresh", "Fresh"), (float("inf"), "transition", "Losing fitness")]
GROUPS = ("running", "cycling", "swimming", "gym", "other")
CTL_DAYS, ATL_DAYS = 42, 7


def group(sport):
    s = (sport or "").lower()
    if "run" in s:
        return "running"
    if "ride" in s or "cycl" in s or "bik" in s:
        return "cycling"
    if "swim" in s:
        return "swimming"
    if any(k in s for k in ("strength", "weight", "gym", "crossfit")):
        return "gym"
    return "other"


def pmc(rows, today):
    """Fitness, fatigue and form by day, from the first workout to today."""
    if not rows:
        return []
    daily = {}
    for r in rows:
        daily[r["day"]] = daily.get(r["day"], 0.0) + r["load"]
    d, ctl, atl, out = min(daily), 0.0, 0.0, []
    while d <= today:
        form = ctl - atl                       # yesterday's values
        load = daily.get(d, 0.0)
        ctl += (load - ctl) / CTL_DAYS
        atl += (load - atl) / ATL_DAYS
        out.append({"day": d.isoformat(), "load": round(load, 1), "fitness": round(ctl, 1),
                    "fatigue": round(atl, 1), "form": round(form, 1)})
        d += dt.timedelta(days=1)
    return out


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


def _groups(rs):
    out = {g: {"load": 0.0, "km": 0.0, "hours": 0.0, "n": 0} for g in GROUPS}
    for r in rs:
        s = out[r["group"]]
        s["load"] += r["load"]; s["km"] += (r["distance_m"] or 0) / 1000
        s["hours"] += r["mins"] / 60; s["n"] += 1
    return {g: {k: round(v, 1) for k, v in s.items()} for g, s in out.items()}


def summary(c, today=None, weeks=12):
    today = today or dt.date.today()
    rows = [dict(r) for r in c.execute(
        "SELECT start, end, sport_name, suffer_score, distance_m, raw, source FROM api_workout "
        "WHERE start IS NOT NULL ORDER BY start")]
    if not rows:
        return None
    for r in rows:
        r["group"] = group(r["sport_name"])
        r["day"] = _day(r["start"])
        r["mins"] = _moving_s(r["raw"], r["start"], r["end"]) / 60
    per_min = {}
    for r in rows:
        if r["suffer_score"] is not None and r["mins"] > 5:
            per_min.setdefault(r["sport_name"], []).append(r["suffer_score"] / r["mins"])
    rate = {k: statistics.median(v) for k, v in per_min.items() if len(v) >= 3}
    # a sport with no Relative Effort of its own (manual swims, gym) borrows the median of all sports
    every = [x for v in per_min.values() for x in v]
    rate_all = statistics.median(every) if len(every) >= 3 else None
    estimated = 0
    for r in rows:
        if r["suffer_score"] is not None:
            r["load"] = float(r["suffer_score"])
        elif r["sport_name"] in rate and r["mins"] > 0:
            r["load"] = rate[r["sport_name"]] * r["mins"]
            estimated += 1
        elif rate_all is not None and r["mins"] > 0:
            r["load"] = rate_all * r["mins"]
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
                   "sports": {k: {kk: round(vv, 1) for kk, vv in v.items()} for k, v in by.items()},
                   "groups": _groups(rs)})

    this_week = [r for r in rows if monday <= r["day"] <= today]
    sport7 = {}
    for r in this_week:
        s = sport7.setdefault(r["sport_name"], {"km": 0.0, "hours": 0.0, "n": 0})
        s["km"] += (r["distance_m"] or 0) / 1000; s["hours"] += r["mins"] / 60; s["n"] += 1
    last = rows[-1]
    curve = pmc(rows, today)
    now = curve[-1] if curve else None
    week_ago = curve[-8] if len(curve) >= 8 else None
    fz = next((z for z in FORM if now and now["form"] < z[0]), None)
    return {
        "fitness": now and now["fitness"], "fatigue": now and now["fatigue"], "form": now and now["form"],
        "fitness_7d": round(now["fitness"] - week_ago["fitness"], 1) if now and week_ago else None,
        "form_zone": fz[1] if fz else None, "form_label": fz[2] if fz else "Not enough data",
        "pmc": curve[-90:],
        "week_groups": _groups(this_week),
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
