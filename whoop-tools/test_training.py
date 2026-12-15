#!/usr/bin/env python3
"""Tests for training.py: "this week" runs Monday to today, weeks run Monday to Sunday, and the
acute:chronic ratio stays on rolling days."""
import datetime as dt, json, os, tempfile, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-training-"), "t.db")
import db, training  # noqa: E402


class TestWeeks(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        self.c.execute("DELETE FROM api_workout")
        for i, (day, sport, load, km) in enumerate([("2026-12-06", "Run", 50, 10),     # Sunday: last week
                                                     ("2026-12-07", "Run", 30, 8),      # Monday
                                                     ("2026-12-09", "VirtualRide", 40, 30)]):
            db.upsert(self.c, "api_workout", {"id": f"strava:{i}", "start": f"{day}T10:00:00Z", "end": f"{day}T11:00:00Z",
                                              "sport_name": sport, "suffer_score": load, "distance_m": km * 1000.0,
                                              "raw": json.dumps({"moving_time": 3600}), "source": "strava"})
        self.c.commit()

    def tearDown(self):
        self.c.close()

    def test_this_week_starts_monday(self):
        L = training.summary(self.c, today=dt.date(2026, 12, 10))           # a Thursday
        self.assertEqual(L["week_start"], "2026-12-07")
        self.assertEqual((L["week_load"], L["week_sessions"], L["week_hours"]), (70.0, 2, 2.0))
        self.assertNotIn("Run", {k for k in L["week_sports"] if L["week_sports"][k]["km"] == 10})
        self.assertEqual(L["acute"], 120.0)                                 # rolling 7 days keeps Sunday
        self.assertEqual([w["week"] for w in L["weeks"][-2:]], ["2026-11-30", "2026-12-07"])
        self.assertEqual(L["weeks"][-2]["load"], 50.0)

    def test_monday_is_a_fresh_week(self):
        L = training.summary(self.c, today=dt.date(2026, 12, 14))
        self.assertEqual((L["week_start"], L["week_load"], L["week_sessions"]), ("2026-12-14", 0.0, 0))
        self.assertEqual(L["week_avg"], round((0 + 0 + 0 + 120) / 4, 1))   # 4 full weeks before this one

    def test_sports_fold_into_groups(self):
        db.upsert(self.c, "api_workout", {"id": "m:1", "start": "2026-12-08T10:00:00Z", "end": "2026-12-08T11:00:00Z",
                                          "sport_name": "swimming", "distance_m": 3000.0, "raw": "{}", "source": "manual"})
        db.upsert(self.c, "api_workout", {"id": "m:2", "start": "2026-12-09T18:00:00Z", "end": "2026-12-09T18:45:00Z",
                                          "sport_name": "Weight Training", "raw": "{}", "source": "manual"})
        self.c.commit()
        L = training.summary(self.c, today=dt.date(2026, 12, 10))
        g = L["week_groups"]
        self.assertEqual((g["running"]["km"], g["cycling"]["hours"], g["swimming"]["km"], g["gym"]["hours"]), (8.0, 1.0, 3.0, 0.8))
        self.assertGreater(g["swimming"]["load"], 0)                        # no Relative Effort: estimated from minutes
        self.assertEqual(L["weeks"][-1]["groups"]["gym"]["n"], 1)
        self.assertEqual(L["week_hours"], 3.8)

    def test_fitness_fatigue_form(self):
        rows = [{"day": dt.date(2026, 12, 1), "load": 70.0}]
        P = training.pmc(rows, dt.date(2026, 12, 2))
        self.assertEqual(P[0]["fitness"], round(70 / 42, 1))
        self.assertEqual(P[0]["fatigue"], 10.0)
        self.assertEqual(P[0]["form"], 0.0)                                 # form uses yesterday's values
        self.assertEqual(P[1]["form"], round(70 / 42 - 10, 1))
        L = training.summary(self.c, today=dt.date(2026, 12, 10))
        self.assertLess(L["form"], 0)                                       # fatigue builds faster than fitness
        self.assertGreater(L["fatigue"], L["fitness"])
        self.assertTrue(-30 <= L["form"] < -10, L["form"])
        self.assertEqual((L["form_zone"], L["form_label"]), ("optimal", "Building"))


if __name__ == "__main__":
    unittest.main()
