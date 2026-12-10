#!/usr/bin/env python3
"""Tests for insights.py: daily scores from estimates, training totals per day, workout zones
and calories, and today's strain shown while the day is still running."""
import json, os, tempfile, time, unittest
import datetime as dt

os.environ.setdefault("WHOOP_DB", os.path.join(tempfile.mkdtemp(prefix="whoop-ins-"), "t.db"))

import db
import insights


class TestInsights(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        db.connect().close()
        for t in ("api_workout", "workout_zones", "strava_detail", "ble_hr"):
            self.c.execute(f"DELETE FROM {t}")
        self.c.execute("CREATE TABLE IF NOT EXISTS estimates (date TEXT, kind TEXT, version TEXT, value REAL, ok INTEGER, "
                       "why TEXT, row TEXT, inputs TEXT, computed_at REAL, PRIMARY KEY (date, kind, version))")
        self.c.execute("DELETE FROM estimates")
        self.now = time.mktime((2026, 12, 10, 18, 0, 0, 0, 0, -1))
        est = [("2026-12-09", "recovery", 72, 1, {"hrv_rmssd_ms": 80.04, "resting_hr": 48}),
               ("2026-12-09", "strain", 14.26, 1, {}),
               ("2026-12-10", "strain", 9.0, 0, {}),          # today, still running: shown
               ("2026-12-08", "strain", 11.0, 0, {}),         # an old day that never finished: not shown
               ("2026-12-10", "sleep", 41, 1, {})]
        self.c.executemany("INSERT INTO estimates(date,kind,version,value,ok,why,row,inputs,computed_at) VALUES(?,?,?,?,?,?,?,?,?)",
                           [(d, k, "v1", v, ok, "", json.dumps(r), "{}", 1) for d, k, v, ok, r in est])
        db.upsert(self.c, "api_workout", {"id": "strava:1", "start": "2026-12-09T12:00:00Z", "end": "2026-12-09T13:00:00Z",
                                          "sport_name": "Run", "distance_m": 10000.0, "avg_hr": 150.4, "source": "strava",
                                          "raw": json.dumps({"moving_time": 3300, "name": "Lunch Run"})})
        db.upsert(self.c, "api_workout", {"id": "w:2", "start": "2026-12-09T18:00:00Z", "end": "2026-12-09T18:30:00Z",
                                          "sport_name": "Ride", "kilojoule": 418.4, "source": "whoop"})
        self.c.executemany("INSERT INTO workout_zones(workout_id,zone,seconds,method) VALUES(?,?,?,?)",
                           [("strava:1", z, s, "streams") for z, s in ((1, 600), (2, 2400), (3, 300))])
        self.c.execute("INSERT INTO strava_detail(workout_id,calories,elevation_m,fetched_at) VALUES('strava:1',700,55,1)")
        self.c.commit()

    def tearDown(self):
        for t in ("api_workout", "workout_zones", "strava_detail", "estimates"):
            self.c.execute(f"DELETE FROM {t}")
        self.c.commit()
        self.c.close()

    def test_days_and_workouts(self):
        s = insights.summary(self.c, now=self.now)
        days = {d["d"]: d for d in s["days"]}
        self.assertEqual(days["2026-12-09"]["recovery"], 72)
        self.assertEqual(days["2026-12-09"]["hrv"], 80.0)
        self.assertEqual(days["2026-12-09"]["strain"], 14.3)
        self.assertEqual(days["2026-12-10"]["strain"], 9.0)
        self.assertTrue(days["2026-12-10"]["strain_partial"])
        self.assertNotIn("strain", days.get("2026-12-08", {}))
        run, ride = s["workouts"]
        self.assertEqual((run["secs"], run["kcal"], run["elev"], run["zones"], run["name"]), (3300, 700, 55, [600, 2400, 300, 0, 0], "Lunch Run"))
        self.assertEqual((ride["secs"], ride["kcal"], ride["zones"]), (1800, 100, None))   # WHOOP kJ → kcal
        self.assertEqual(days[run["d"]]["sessions"], 2 if run["d"] == ride["d"] else 1)


if __name__ == "__main__":
    unittest.main()
