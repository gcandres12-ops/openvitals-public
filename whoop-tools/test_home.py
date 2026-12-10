#!/usr/bin/env python3
"""Tests for home.py: today's workouts with their strain, and last night's vitals (a vital the
strap can't give says why instead of showing a number)."""
import json, os, tempfile, time, unittest
import datetime as dt

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-home-"), "t.db")
import db, home, scores  # noqa: E402


class TestHome(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        self.c.execute(scores.SCHEMA)
        self.now = time.mktime(time.strptime("2026-12-10 18:00", "%Y-%m-%d %H:%M"))
        start = self.now - 3 * 3600                                     # 15:00 today, local
        iso = lambda t: dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        db.upsert(self.c, "api_workout", {"id": "strava:1", "start": iso(start), "end": iso(start + 2400),
                                          "sport_name": "Run", "source": "strava", "distance_m": 8000.0,
                                          "raw": json.dumps({"name": "Tempo"})})
        db.upsert(self.c, "api_workout", {"id": "strava:2", "start": iso(start - 86400), "end": iso(start - 86400 + 1800),
                                          "sport_name": "Ride", "source": "strava"})
        self.c.executemany("INSERT OR REPLACE INTO ble_hr(ts,hr,rr_ms) VALUES(?,?,?)",
                           [(float(t), 160, None) for t in range(int(start), int(start) + 2400)])
        self.c.commit()

    def tearDown(self):
        self.c.close()

    def test_today_workouts_carry_strain(self):
        w = home.today_workouts(self.c, dt.date.fromtimestamp(self.now), self.now)
        self.assertEqual([x["id"] for x in w], ["strava:1"])           # yesterday's ride is not today
        self.assertEqual((w[0]["name"], w[0]["secs"]), ("Tempo", 2400))
        self.assertGreater(w[0]["strain"], 5)

    def test_vitals_say_why_when_missing(self):
        v = home.vitals(self.c, dt.date.fromtimestamp(self.now), {"resting_hr": 47.0, "hrv_rmssd_ms": 90.0}, {})
        self.assertEqual((v["rhr"]["value"], v["hrv"]["value"]), (47.0, 90.0))
        self.assertIsNone(v["spo2"]["value"])
        self.assertTrue(v["spo2"]["why"])
        self.assertEqual(v["resp_rate"]["why"], "No night recorded")


if __name__ == "__main__":
    unittest.main()
