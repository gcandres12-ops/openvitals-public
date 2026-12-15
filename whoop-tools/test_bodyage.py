#!/usr/bin/env python3
"""Body age (bodyage.py): each habit's hazard ratio turned into years, and when it says it is learning."""
import datetime as dt, json, os, tempfile, time, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-bodyage-"), "t.db")
import bodyage, db, sleep  # noqa: E402

NOW = time.mktime((2026, 12, 13, 12, 0, 0, 0, 0, -1))
TODAY = dt.date.fromtimestamp(NOW)


class TestFactors(unittest.TestCase):
    def test_typical_adult_is_zero_years(self):
        self.assertAlmostEqual(bodyage.years(bodyage.hr_rhr(70)), 0)
        self.assertAlmostEqual(bodyage.years(bodyage.hr_activity(150)), 0)
        self.assertAlmostEqual(bodyage.years(bodyage.hr_sleep(7.5)), 0)
        self.assertAlmostEqual(bodyage.years(bodyage.hr_regularity(60)), 0)
        self.assertAlmostEqual(bodyage.years(bodyage.hr_strength(0)), 0)

    def test_doubled_risk_is_eight_years(self):
        self.assertAlmostEqual(bodyage.YEARS_PER_LN_HR * 0.6931, 8, places=2)

    def test_directions(self):
        self.assertLess(bodyage.years(bodyage.hr_rhr(55)), 0)
        self.assertGreater(bodyage.years(bodyage.hr_rhr(85)), 0)
        self.assertGreater(bodyage.years(bodyage.hr_activity(0)), 0)
        self.assertLess(bodyage.years(bodyage.hr_activity(300)), 0)
        self.assertGreater(bodyage.years(bodyage.hr_sleep(5)), 0)
        self.assertGreater(bodyage.years(bodyage.hr_sleep(10)), 0)
        self.assertLess(bodyage.years(bodyage.hr_strength(60)), 0)

    def test_capped_and_floored(self):
        self.assertEqual(bodyage.years(100.0), bodyage.CAP)
        self.assertEqual(bodyage.years(0.001), -bodyage.CAP)
        # no extra credit below 45 bpm: the studies have few people there
        self.assertEqual(bodyage.hr_rhr(37), bodyage.hr_rhr(45))


class TestCompute(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        self.c.executescript(sleep.SCHEMA)
        for t in ("ble_hr", "ext_hr", "api_workout", "daily_night", "sleep_night", "api_profile"):
            self.c.execute(f"DELETE FROM {t}")

    def tearDown(self):
        self.c.rollback()
        self.c.close()

    def nights(self, n, rhr=60, hours=7.5, mid_jitter_min=0):
        for i in range(n):
            d = TODAY - dt.timedelta(days=i)
            onset = time.mktime((d.year, d.month, d.day, 0, 0, 0, 0, 0, -1)) - 3600 + (i % 2) * mid_jitter_min * 60
            self.c.execute("INSERT OR REPLACE INTO daily_night(date, rhr) VALUES(?, ?)", (d.isoformat(), rhr))
            self.c.execute("INSERT OR REPLACE INTO sleep_night(date, onset, wake, asleep_s, status) VALUES(?,?,?,?, 'done')",
                           (d.isoformat(), onset, onset + hours * 3600 + 1800, hours * 3600))

    def test_needs_a_year_of_birth(self):
        out = bodyage.compute(self.c, NOW)
        self.assertFalse(out["ready"])
        self.assertIn("year of birth", out["why"])

    def test_year_of_birth_alone_is_enough(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(3)
        out = bodyage.compute(self.c, NOW)
        self.assertTrue(out["ready"])
        self.assertEqual(out["age"], 36)

    def test_learning_until_three_nights(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(2)
        out = bodyage.compute(self.c, NOW)
        self.assertFalse(out["ready"])
        rhr = next(f for f in out["factors"] if f["key"] == "rhr")
        self.assertEqual(rhr["learning"], "2 of 3 nights")

    def test_adds_the_factors_to_the_age(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(10, rhr=50, hours=7.5, mid_jitter_min=20)
        out = bodyage.compute(self.c, NOW)
        ok = [f for f in out["factors"] if f["ok"]]
        self.assertEqual({f["key"] for f in ok}, {"rhr", "activity", "sleep", "regularity", "strength"})
        self.assertAlmostEqual(out["delta"], round(sum(f["years"] for f in ok), 1), places=1)
        self.assertAlmostEqual(out["body_age"], 36 + out["delta"], places=1)
        sleep = next(f for f in ok if f["key"] == "sleep")
        self.assertEqual(sleep["years"], 0.0)                  # 7 h 30 is the reference
        reg = next(f for f in ok if f["key"] == "regularity")
        self.assertLess(reg["years"], 0)                        # mid-sleep moving ±10 min is very regular
        act = next(f for f in ok if f["key"] == "activity")
        self.assertGreater(act["years"], 0)                     # no heart rate above 64% of max: inactive

    def test_logged_gym_counts_as_strength(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(3)
        for i in range(4):
            s = NOW - (i * 7 + 1) * 86400
            f = "%Y-%m-%dT%H:%M:%S.000Z"
            db.upsert(self.c, "api_workout", {"id": f"manual:g{i}", "sport_name": "strength", "source": "manual",
                      "start": time.strftime(f, time.gmtime(s)), "end": time.strftime(f, time.gmtime(s + 2700)),
                      "score_state": "SCORED", "raw": "{}", "zone_raw": "{}"})
        st = next(f for f in bodyage.compute(self.c, NOW)["factors"] if f["key"] == "strength")
        self.assertEqual(st["value"], "45 min/week")
        self.assertLess(st["years"], 0)

    def test_cache_dropped_when_a_night_changes(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(4)
        self.assertEqual(next(f for f in bodyage.get(self.c, NOW)["factors"] if f["key"] == "sleep")["learning"], "4 of 5 nights")
        self.nights(5)                                          # a fifth night is stored a minute later
        out = bodyage.get(self.c, NOW + 60)
        self.assertTrue(next(f for f in out["factors"] if f["key"] == "sleep")["ok"])

    def test_get_caches(self):
        self.c.execute("INSERT INTO api_profile(key, value) VALUES('birth_year', '1990')")
        self.nights(3)
        a = bodyage.get(self.c, NOW)
        calls = []
        orig = bodyage.compute
        bodyage.compute = lambda c, now=None: calls.append(now) or orig(c, now)
        try:
            self.assertEqual(bodyage.get(self.c, NOW + 60)["body_age"], a["body_age"])
            self.assertEqual(calls, [])                         # nothing changed: the cached copy
            bodyage.get(self.c, NOW + bodyage.CACHE_S + 1)
            self.assertEqual(len(calls), 1)                     # too old: worked out again
        finally:
            bodyage.compute = orig

if __name__ == "__main__":
    unittest.main()
