#!/usr/bin/env python3
"""Home's Vitals tiles: calories while the day is going (the running total), and last night's
approximate skin temperature before your usual is known."""
import os, tempfile, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-tiles-"), "t.db")
import db, energy, home, signals  # noqa: E402


class TestTiles(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        for k, v in (("sex", "male"), ("weight_kg", "70"), ("height_cm", "178"), ("birth_year", "1995")):
            energy.set_profile(self.c, k, v)

    def tearDown(self):
        self.c.rollback()
        self.c.close()

    def test_calories_so_far_while_the_day_runs(self):
        k = home.calories(self.c, {"kilojoule": None, "energy_why": "the day isn't over yet"},
                          {"ongoing": True, "energy": {"kcal": 1441.4}})
        self.assertEqual((k["value"], k.get("so_far")), (1441, True))

    def test_calories_of_a_finished_day(self):
        k = home.calories(self.c, {"kilojoule": 2500 * energy.KJ_PER_KCAL}, {"ongoing": False, "energy": {"kcal": 2500}})
        self.assertEqual(k["value"], 2500)
        self.assertFalse(k.get("so_far"))

    def test_no_running_total_without_heart_rate(self):
        k = home.calories(self.c, {"kilojoule": None, "energy_why": "x"}, {"ongoing": True, "energy": {}})
        self.assertIsNone(k["value"])

    def test_skin_temperature_approximate(self):
        self.assertAlmostEqual(signals.approx_c(signals.PAIR_RAW), signals.PAIR_C)
        self.assertAlmostEqual(signals.approx_c(signals.PAIR_RAW - 10), signals.PAIR_C - 1)
        self.assertIsNone(signals.approx_c(None))


if __name__ == "__main__":
    unittest.main()
