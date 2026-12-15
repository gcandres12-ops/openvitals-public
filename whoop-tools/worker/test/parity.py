#!/usr/bin/env python3
"""Run the Python scoring (scores.py generic-v1, energy.py, bodyage.py, learn.py, training.py)
on synthetic strap-style data and print the inputs and Python's answers as JSON, for
parity.test.js to recompute with the JavaScript port. Nothing here reads whoop.db: the data lives
in a throwaway database in a temp folder, and every number is made up (seeded, so repeatable).

    python3 worker/test/parity.py > out.json
"""
import json, math, os, random, sys, tempfile, time

os.environ["TZ"] = "Europe/Madrid"
time.tzset()
TMP = tempfile.mkdtemp(prefix="vitals-parity-")
os.environ["WHOOP_DB"] = os.path.join(TMP, "parity.db")
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))

import db, energy, learn, metrics, scores, training, bodyage  # noqa: E402

rng = random.Random(7)
TODAY = "2026-12-10"
NOW = time.mktime(time.strptime(TODAY + " 20:00", "%Y-%m-%d %H:%M"))
mid = lambda d: time.mktime(time.strptime(d, "%Y-%m-%d"))

c = db.connect()
c.execute(scores.SCHEMA)
import sleep as sleepmod  # noqa: E402
c.execute(sleepmod.SCHEMA)

# ---- body data
profile = {"sex": "female", "weight_kg": "58", "height_cm": "165", "birth_year": "1996"}
for k, v in profile.items():
    c.execute("INSERT INTO api_profile(key, value) VALUES(?, ?)", (k, v))

# ---- 20 nights (sleep_night) and their rhr / hrv (daily_night), all before TODAY's night
nights = []
for i in range(20, 0, -1):
    d = scores._shift(TODAY, -i + 1)                      # nights waking on TODAY-19 .. TODAY
    onset = mid(d) - 3600 * rng.uniform(0.5, 1.8)         # 22:12 to 23:30 the evening before
    wake = mid(d) + 3600 * rng.uniform(6.2, 7.8)
    awake = rng.uniform(10, 50) * 60
    n = {"date": d, "onset": onset, "wake": wake, "asleep_s": wake - onset - awake, "awake_s": awake,
         "wakeups": rng.randint(0, 3), "rhr": None, "hrv": None, "usual_s": None, "status": "done",
         "headline": "", "detail": "", "segments": "[]", "computed_at": NOW, "trace": None}
    nights.append(n)
    c.execute(f"INSERT INTO sleep_night({sleepmod.COLS}) VALUES({','.join('?' * 15)})", [n[k] for k in sleepmod.COLS.split(",")])
    if d < TODAY:
        c.execute("INSERT INTO daily_night(date, rhr, hrv, n_rr) VALUES(?,?,?,?)",
                  (d, round(rng.uniform(52, 60), 1), round(rng.uniform(38, 62), 1), 900))

# ---- heart rate: 26 days at one reading every 5 minutes, then the last 2 days every second
rows = []
t = mid(scores._shift(TODAY, -27))
end_sparse = mid(scores._shift(TODAY, -1)) - 6 * 3600
while t < end_sparse:
    h = (t - mid(learn._date(t))) / 3600
    base = 56 if h < 7 else 74
    hr = int(base + rng.uniform(-4, 8) + (rng.random() < 0.04) * rng.uniform(40, 90))
    rows.append((t, hr, None))
    t += 300
night = [n for n in nights if n["date"] == TODAY][0]
workout = (mid(scores._shift(TODAY, -1)) + 18 * 3600, mid(scores._shift(TODAY, -1)) + 18.75 * 3600)
t = end_sparse
rr_prev = None
while t < NOW:
    asleep = night["onset"] <= t < night["wake"]
    if workout[0] <= t < workout[1]:
        hr = int(150 + 25 * math.sin((t - workout[0]) / 600) + rng.uniform(-3, 3))
    elif asleep:
        hr = int(54 + 3 * math.sin(t / 1800) + rng.uniform(-2, 2))
    else:
        hr = int(76 + 8 * math.sin(t / 3000) + rng.uniform(-5, 5))
    rr = None
    if asleep:
        base_rr = 60000 / hr
        x = base_rr + rng.uniform(-25, 25)
        rr = str(round(x))
    rows.append((t, hr, rr))
    t += 1
c.executemany("INSERT OR REPLACE INTO ble_hr(ts, hr, rr_ms) VALUES(?,?,?)", rows)

# ---- workouts with Relative Effort (training) and one strength session (body age)
wk = []
for i in range(40):
    d = scores._shift(TODAY, -i * 2)
    start = mid(d) + 17 * 3600 + rng.randint(0, 3600)
    secs = rng.randint(20, 80) * 60
    sport = rng.choice(["running", "cycling", "yoga", "strength training"])
    suffer = round(secs / 60 * rng.uniform(0.6, 2.2), 1) if rng.random() < 0.8 else None
    w = {"id": f"w{i}", "start": scores._iso(start), "end": scores._iso(start + secs), "sport_name": sport,
         "suffer_score": suffer, "distance_m": rng.randint(2000, 30000) if sport in ("running", "cycling") else None,
         "raw": None, "source": "strava"}
    wk.append(w)
    c.execute("INSERT INTO api_workout(id, start, end, sport_name, suffer_score, distance_m, raw, source) VALUES(?,?,?,?,?,?,?,?)",
              (w["id"], w["start"], w["end"], w["sport_name"], w["suffer_score"], w["distance_m"], w["raw"], w["source"]))
c.commit()

# ---- Python's answers
base = scores.get_model(c, scores.GENERIC)
out = {"tz": "Europe/Madrid", "today": TODAY, "now": NOW, "profile": profile, "nights": nights,
       "daily_night": [dict(r) for r in c.execute("SELECT date, rhr, hrv, n_rr FROM daily_night ORDER BY date")],
       "workouts": wk, "hr": [[r[0], r[1]] for r in rows], "cases": {}}
cases = out["cases"]

d = scores._shift(TODAY, -1)                            # yesterday: a whole day at 1 Hz from its 04:00 on
u = learn.usual(c, d)
m = scores.personalise(c, d, base)
rest = u.get("rhr") or m["strain"]["rest_default"]
st = scores.strain(c, d, rest, m["strain"], NOW)
a, b, ongoing = scores.day_window(c, d, NOW)
body, _ = energy.profile(c)
e = energy.energy(c, a, b, rest, st["inputs"]["max_hr"], body, energy.age_on(body, d), scores.ENERGY_V1)
kj, einp = energy.for_day(c, d, a, b, rest, st["inputs"]["max_hr"], ongoing, scores.ENERGY_V1, scores.GATES["strain_coverage"])
cases["strain"] = {"date": d, "a": a, "b": b, "ongoing": ongoing, "rest": rest, "usual": u, "max_hr": m["strain"]["max_hr"],
                   "max_hr_from": m["strain"]["max_hr_from"], "seen": scores.seen_max_hr(c), "est": st,
                   "energy": e, "energy_kj": kj, "energy_inputs": einp}
cases["workout"] = {"a": workout[0], "b": workout[1], "rest": rest, "max_hr": m["strain"]["max_hr"],
                    "est": scores.workout_strain(c, workout[0], workout[1], NOW)}

# sleep for TODAY, after yesterday's strain (held back or not: pass the raw value as the app would)
ms = scores.personalise(c, TODAY, base)
prev_sleep = scores.sleep(c, d, None, None, scores.personalise(c, d, base)["sleep"])
sl = scores.sleep(c, TODAY, st["value"], prev_sleep, ms["sleep"])
cases["sleep"] = {"date": TODAY, "prev_strain": st["value"], "prev_sleep": prev_sleep, "baseline_h": ms["sleep"]["baseline_h"],
                  "baseline_from": ms["sleep"]["baseline_from"], "est": sl,
                  "consistency": scores.consistency(c, TODAY, ms["sleep"])}

# recovery for TODAY: the night's resting HR and HRV from the 1 Hz beats, against daily_night
window = ((night["onset"] - mid(TODAY)) / 3600, (night["wake"] - mid(TODAY)) / 3600)
ns = metrics.night_stats(c, mid(TODAY), window)
u_t = learn.usual(c, TODAY)
rc = scores.recovery(c, TODAY, sl, ms["recovery"])
cases["recovery"] = {"night": {"resting": ns["resting"], "rmssd": ns["rmssd"], "n_rr": ns["n_rr"], "suspect": ns["suspect"]},
                     "usual": u_t, "est": rc, "wake": night["wake"]}

# body age at NOW, and training load for TODAY
cases["bodyage"] = bodyage.compute(c, NOW)
cases["bodyage_max_hr"] = scores.personal_max_hr(c, base["strain"])[0]
cases["training"] = training.summary(c, __import__("datetime").date.fromisoformat(TODAY))
# scores.recovery stored today's night as one of "your usual": body age saw it
out["daily_night_after"] = [dict(r) for r in c.execute("SELECT date, rhr, hrv, n_rr FROM daily_night ORDER BY date")]

json.dump(out, sys.stdout, default=str)
c.close()
for f in os.listdir(TMP):
    os.remove(os.path.join(TMP, f))
os.rmdir(TMP)
