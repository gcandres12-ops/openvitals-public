#!/usr/bin/env python3
"""Strava heart rate drawn where the strap recorded nothing (scores.ext_fill): kept in the strap's
gaps, dropped where the strap has readings, bucketed to 10 seconds."""
import os, tempfile, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-ext-"), "t.db")
import db, scores  # noqa: E402

T0 = 1_796_900_000


class TestExtFill(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        for t in ("ble_hr", "ext_hr"):
            self.c.execute(f"DELETE FROM {t}")

    def tearDown(self):
        self.c.rollback()
        self.c.close()

    def test_fills_only_the_gap(self):
        # strap for the first 10 minutes, then off; Strava for 30 minutes from the start
        self.c.executemany("INSERT INTO ble_hr(ts,hr,rr_ms) VALUES(?,?,'')", [(T0 + s, 60) for s in range(600)])
        self.c.executemany("INSERT INTO ext_hr(ts,hr,source,workout_id) VALUES(?,?,'strava','w1')",
                           [(T0 + s, 140) for s in range(0, 1800, 2)])
        f = scores.ext_fill(self.c, T0, T0 + 3600)
        self.assertTrue(f)
        self.assertGreaterEqual(f[0][0], T0 + 600)            # nothing while the strap was on
        self.assertTrue(all(h == 140 for _, h in f))
        self.assertEqual(len({t for t, _ in f}), len(f))       # one point per 10 s
        self.assertTrue(all(t % 10 == 0 for t, _ in f))

    def test_nothing_without_strava(self):
        self.assertEqual(scores.ext_fill(self.c, T0, T0 + 3600), [])


if __name__ == "__main__":
    unittest.main()
