#!/usr/bin/env python3
"""Data for the Insights screens: Overview (recovery heatmap, this week vs last), Workouts,
Analytics and Profile. One JSON the page slices by date range itself, so a custom
range needs no new request. Scores come from the stored daily estimates (and WHOOP's own scores
where an archive exists); training comes from every workout, Strava's included. Missing days
stay missing: nothing is filled in or invented."""
import datetime as dt
import json
import time

def _local_day(iso):
    """Local calendar date of an ISO-8601 UTC timestamp, or None."""
    if not iso:
        return None
    try:
        t = dt.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.timezone.utc)
    return t.astimezone().date().isoformat()


def _secs(a, b):
    try:
        x = dt.datetime.fromisoformat(str(a).replace("Z", "+00:00"))
        y = dt.datetime.fromisoformat(str(b).replace("Z", "+00:00"))
        return max(0, int((y - x).total_seconds()))
    except (TypeError, ValueError):
        return None


def _has(c, t):
    return c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone() is not None


def _days(c, today):
    """{date: {recovery, strain, sleep, hrv, rhr}} from WHOOP's archive, then the strap's own
    estimates on top (newer, and the only source once the archive ends)."""
    days = {}

    def put(d, **kv):
        if d:
            row = days.setdefault(d, {})
            row.update({k: v for k, v in kv.items() if v is not None})

    if _has(c, "api_recovery"):
        for r in c.execute("SELECT created_at, recovery_score, hrv_rmssd_ms, resting_hr FROM api_recovery"):
            put(_local_day(r[0]), recovery=r[1], hrv=r[2], rhr=r[3])
    if _has(c, "api_sleep"):
        for r in c.execute("SELECT end, sleep_perf FROM api_sleep WHERE COALESCE(nap,0)=0"):
            put(_local_day(r[0]), sleep=r[1])
    if _has(c, "api_cycle"):
        for r in c.execute("SELECT start, strain FROM api_cycle"):
            put(_local_day(r[0]), strain=r[1])
    if _has(c, "estimates"):
        # today's strain counts while the day is still running; every other estimate only when final
        for r in c.execute("SELECT date, kind, value, ok, row FROM estimates ORDER BY computed_at"):
            d, kind, v, ok, raw = r
            try:
                row = json.loads(raw) if raw else {}
            except ValueError:
                row = {}
            if kind == "recovery":
                put(d, recovery=v if ok else None, hrv=row.get("hrv_rmssd_ms"), rhr=row.get("resting_hr"))
            elif kind == "sleep" and ok:
                put(d, sleep=v)
            elif kind == "strain" and (ok or d == today):
                put(d, strain=v, strain_partial=None if ok else True)
    for v in days.values():
        for k in ("recovery", "sleep", "hrv", "rhr"):
            if v.get(k) is not None:
                v[k] = round(float(v[k]), 1)
        if v.get("strain") is not None:
            v["strain"] = round(float(v["strain"]), 1)
    return days


def _workouts(c):
    zones = {}
    if _has(c, "workout_zones"):
        for wid, z, s in c.execute("SELECT workout_id, zone, seconds FROM workout_zones"):
            zones.setdefault(wid, [0, 0, 0, 0, 0])
            if 1 <= int(z) <= 5:
                zones[wid][int(z) - 1] = int(s or 0)
    detail = {}
    if _has(c, "strava_detail"):
        detail = {r[0]: (r[1], r[2]) for r in c.execute("SELECT workout_id, calories, elevation_m FROM strava_detail")}
    out = []
    for r in c.execute("SELECT id, start, end, sport_name, avg_hr, max_hr, kilojoule, distance_m, strain, raw, source "
                       "FROM api_workout ORDER BY start"):
        wid, start, end, sport, avg_hr, max_hr, kj, dist, strain, raw, source = r
        try:
            a = json.loads(raw) if raw else {}
        except ValueError:
            a = {}
        cal, elev = detail.get(wid, (None, None))
        if cal is None and kj is not None:
            cal = kj / 4.184 if source != "strava" else kj   # Strava kJ is work done: ~1 kcal burned per kJ
        out.append({
            "id": wid, "d": _local_day(start), "start": start, "sport": sport,
            "secs": a.get("moving_time") or _secs(start, end),
            "dist": round(dist) if dist else None,
            "avg_hr": round(avg_hr) if avg_hr else None, "max_hr": round(max_hr) if max_hr else None,
            "kcal": round(cal) if cal else None,
            "elev": round(elev if elev is not None else a.get("total_elevation_gain") or 0) or None,
            "strain": strain, "zones": zones.get(wid), "name": a.get("name"),
        })
    return out


def summary(c, now=None):
    now = now or time.time()
    today = dt.date.fromtimestamp(now).isoformat()
    import home
    days = _days(c, today)
    work = _workouts(c)
    for w in work:
        if w["d"]:
            row = days.setdefault(w["d"], {})
            row["train_s"] = row.get("train_s", 0) + (w["secs"] or 0)
            row["sessions"] = row.get("sessions", 0) + 1
    first_hr = c.execute("SELECT MIN(ts) FROM ble_hr WHERE hr > 0").fetchone()[0]
    return {
        "date": today,
        "first_strap_day": dt.date.fromtimestamp(first_hr).isoformat() if first_hr else None,
        "streak": home.streak(c, dt.date.fromisoformat(today)),
        "days": [{"d": d, **days[d]} for d in sorted(days)],
        "workouts": work,
    }


if __name__ == "__main__":
    import db
    s = summary(db.connect())
    print(json.dumps({k: (len(v) if isinstance(v, list) else v) for k, v in s.items()}, indent=1))
