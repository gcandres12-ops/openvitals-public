#!/usr/bin/env python3
"""Body age: your age, moved up or down by how your habits and heart compare with what large
studies link to a longer life. An estimate from population research, not a medical measure.

How a factor turns into years. Each study gives a hazard ratio (HR): how much more or less likely
people with that habit were to die over the study, against a reference group. Across adults the
risk of dying roughly doubles every 8 years of age (the Gompertz law), so a hazard ratio HR is
worth about 8 x log2(HR) = 11.5 x ln(HR) years of age. Each factor here is compared with a typical
adult, capped at CAP years either way, and the factors are added to your age.

Factors (weights and sources):
  Resting heart rate  Aune et al. 2017, Nutr Metab Cardiovasc Dis, meta-analysis of 87 studies:
                      all-cause mortality HR 1.09 per 10 bpm. Typical adult 70 bpm; below 45 bpm
                      counts as 45 (the studies have few people lower, so no extra credit).
  Activity            Arem et al. 2015, JAMA Intern Med, 661,000 adults: HR by weekly moderate-
                      equivalent minutes (vigorous counts double, as in the guidelines): 0 min 1.00,
                      75 0.80, 150 0.69, 300 0.63, 450+ 0.61. Typical adult 150 min (half of
                      adults meet the guideline). Moderate is 64-76% of max heart rate, vigorous
                      77%+ (ACSM), from the strap and Strava heart rate over the last 28 days.
  Sleep duration      Cappuccio et al. 2010, Sleep, meta-analysis: short sleep HR 1.12, long sleep
                      1.30, against 7-8 h in bed. Measured asleep time runs ~30 min under time in
                      bed, so here 6.5-8.5 h asleep is the reference; 5.5 h or less 1.12, 9.5 h or
                      more 1.30, straight lines between.
  Sleep regularity    Windred et al. 2024, Sleep: the most regular sleepers had 20-48% lower
                      mortality than the least regular. Their regularity index is turned into
                      the spread (SD) of your mid-sleep time here, which is our approximation:
                      30 min or less 0.90, 60 min the typical adult 1.00, 120 min or more 1.25.
  Strength training   Momma et al. 2022, Br J Sports Med, meta-analysis: 30-60 min a week of
                      muscle-strengthening HR 0.83 against none. Typical adult none. Counts the
                      workouts you log as gym/strength in the app.

Left out on purpose: steps (the strap counts wrist movement on a bike or in the water as steps:
37,524 on a ride and swim day), HRV (this strap's HRV scale isn't checked against a reference),
VO2max (estimating it from resting heart rate would count resting heart rate twice).
"""
import datetime as dt
import json
import math
import statistics
import time

import db
import scores

YEARS_PER_LN_HR = 8 / math.log(2)        # 11.5: Gompertz, risk doubles every 8 years
CAP = 4.5                                # years one factor can move you, either way
WINDOW = 28                              # days of activity
NIGHTS = 14                              # nights looked back on for heart rate and sleep
CACHE_S = 30 * 60
STATE = "body_age"


def years(hr):
    return max(-CAP, min(CAP, YEARS_PER_LN_HR * math.log(hr)))


def _interp(x, pts):
    if x <= pts[0][0]:
        return pts[0][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return pts[-1][1]


def hr_rhr(rhr):
    return 1.09 ** ((max(45.0, rhr) - 70.0) / 10.0)


ACTIVITY = [(0, 1.00), (75, 0.80), (150, 0.69), (300, 0.63), (450, 0.61)]


def hr_activity(mins):
    return _interp(mins, ACTIVITY) / 0.69


def hr_sleep(hours):
    if hours < 6.5:
        return _interp(hours, [(5.5, 1.12), (6.5, 1.0)])
    if hours > 8.5:
        return _interp(hours, [(8.5, 1.0), (9.5, 1.30)])
    return 1.0


def hr_regularity(sd_min):
    return _interp(sd_min, [(30, 0.90), (60, 1.0), (120, 1.25)])


def hr_strength(mins_week):
    return _interp(mins_week, [(0, 1.0), (30, 0.83)])


def _nights(c, today):
    since = (today - dt.timedelta(days=NIGHTS)).isoformat()
    try:
        return [dict(r) for r in c.execute(
            "SELECT date, onset, wake, asleep_s FROM sleep_night WHERE status='done' AND date > ? AND date <= ? "
            "AND asleep_s > 3 * 3600 ORDER BY date", (since, today.isoformat()))]
    except Exception:
        return []


def _activity(c, now, max_hr):
    """Weekly moderate-equivalent minutes over the last WINDOW days, and the days with heart rate."""
    a = now - WINDOW * 86400
    mod = vig = 0.0
    days = set()
    prev = None
    for ts, hr, cap in scores.hr_samples(c, a, now):
        if prev is not None:
            step = min(ts - prev[0], prev[2])
            if prev[1] >= 0.77 * max_hr:
                vig += step
            elif prev[1] >= 0.64 * max_hr:
                mod += step
        days.add(int(ts // 86400))
        prev = (ts, hr, cap)
    return (mod + 2 * vig) / 60 / (WINDOW / 7), mod / 60, vig / 60, len(days)


def _strength(c, now):
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now - WINDOW * 86400))
    mins = 0.0
    for s, e in c.execute("SELECT start, end FROM api_workout WHERE start >= ? AND (lower(sport_name) LIKE '%strength%' "
                          "OR lower(sport_name) LIKE '%weight%' OR lower(sport_name) LIKE '%gym%' "
                          "OR lower(sport_name) LIKE '%crossfit%')", (since,)):
        try:
            mins += (scores._parse_iso(e) - scores._parse_iso(s)) / 60
        except Exception:
            pass
    return mins / (WINDOW / 7)


def _fmt_hm(h):
    m = round(h * 60)
    return f"{m // 60} h {m % 60:02d}"


def birth_age(c, today):
    """Age this year from the year of birth alone (the other body data isn't needed here)."""
    r = c.execute("SELECT value FROM api_profile WHERE key='birth_year'").fetchone()
    try:
        y = int(float(r[0]))
    except (TypeError, ValueError):
        return None
    return float(today.year - y) if 1900 <= y <= today.year - 10 else None


def compute(c, now=None):
    """Body age now, with each factor and why. None without an age in the body data."""
    now = now or time.time()
    today = dt.date.fromtimestamp(now)
    age = birth_age(c, today)
    if not age:
        return {"ready": False, "why": "Add your year of birth in your body data to get a body age."}
    base = scores.get_model(c, scores.current(c))
    max_hr, _src = scores.personal_max_hr(c, base["strain"])
    f = []

    def add(key, name, ok, hr=None, value=None, sub=None, learning=None):
        y = round(years(hr), 1) if ok else None
        f.append({"key": key, "name": name, "ok": ok, "years": y, "value": value, "sub": sub,
                  "learning": None if ok else learning})

    # resting heart rate: median of your recent nights (daily_night, written by scores.update)
    since = (today - dt.timedelta(days=NIGHTS)).isoformat()
    rhrs = [r[0] for r in c.execute("SELECT rhr FROM daily_night WHERE date > ? AND date <= ? AND rhr IS NOT NULL",
                                    (since, today.isoformat()))]
    if len(rhrs) >= 3:
        rhr = statistics.median(rhrs)
        add("rhr", "Resting heart rate", True, hr_rhr(rhr), f"{rhr:.0f} bpm",
            f"median of {len(rhrs)} nights · typical adult 70")
    else:
        add("rhr", "Resting heart rate", False, learning=f"{len(rhrs)} of 3 nights")

    week, mod, vig, days = _activity(c, now, max_hr)
    add("activity", "Activity", True, hr_activity(week), f"{week:.0f} min/week",
        f"moderate {mod / (WINDOW / 7):.0f} + vigorous {vig / (WINDOW / 7):.0f} (counts double) · guideline 150")

    nights = _nights(c, today)
    if len(nights) >= 5:
        hrs = statistics.mean(n["asleep_s"] for n in nights) / 3600
        add("sleep", "Sleep", True, hr_sleep(hrs), f"{_fmt_hm(hrs)} a night", f"average of {len(nights)} nights · 6 h 30–8 h 30 asleep is ideal")
    else:
        add("sleep", "Sleep", False, learning=f"{len(nights)} of 5 nights")

    if len(nights) >= 7:
        # spread of mid-sleep time, in minutes, around its own (circular) average
        mids = [((n["onset"] + n["wake"]) / 2 % 86400) / 86400 * 2 * math.pi for n in nights]
        sx, sy = sum(math.cos(m) for m in mids) / len(mids), sum(math.sin(m) for m in mids) / len(mids)
        r = min(0.999999, math.hypot(sx, sy))
        sd = math.sqrt(-2 * math.log(r)) / (2 * math.pi) * 1440
        add("regularity", "Sleep regularity", True, hr_regularity(sd), f"±{sd:.0f} min",
            f"how much your mid-sleep time moves · typical adult ±60")
    else:
        add("regularity", "Sleep regularity", False, learning=f"{len(nights)} of 7 nights")

    sw = _strength(c, now)
    add("strength", "Strength training", True, hr_strength(sw), f"{sw:.0f} min/week",
        "gym sessions you log · 30+ min a week counts fully")

    ready = [x for x in f if x["ok"]]
    if len(ready) < 3 or not any(x["key"] == "rhr" for x in ready):
        return {"ready": False, "age": age, "factors": f,
                "why": "Learning: needs 3 nights of resting heart rate first."}
    delta = round(sum(x["years"] for x in ready), 1)
    return {"ready": True, "age": age, "body_age": round(age + delta, 1), "delta": delta, "factors": f,
            "learning": [x["name"] for x in f if not x["ok"]], "computed_at": now}


def _inputs(c):
    """Changes whenever a night is stored or recomputed, a resting heart rate is added or the year of
    birth changes: the cache is dropped then, not up to CACHE_S later."""
    def one(sql):
        try:
            return c.execute(sql).fetchone()[0]
        except Exception:
            return None
    return [one("SELECT MAX(computed_at) FROM sleep_night"), one("SELECT COUNT(*) FROM sleep_night WHERE status='done'"),
            one("SELECT COUNT(rhr) FROM daily_night"), one("SELECT value FROM api_profile WHERE key='birth_year'")]


def get(c, now=None):
    """compute(), at most every CACHE_S (Home asks every 15 s), or sooner when its inputs change."""
    now = now or time.time()
    try:
        cached = json.loads(db.get_state(c, STATE) or "null")
    except ValueError:
        cached = None
    key = _inputs(c)
    if cached and now - cached.get("_at", 0) < CACHE_S and cached.get("_in") == key:
        return cached
    out = compute(c, now)
    out["_at"], out["_in"] = now, key
    db.set_state(c, STATE, json.dumps(out))
    c.commit()
    return out


if __name__ == "__main__":
    c = db.connect()
    print(json.dumps(compute(c), indent=1))
