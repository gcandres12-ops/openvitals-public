#!/usr/bin/env python3
"""Tests for off-wrist detection from skin temperature (decode.mark_cold): a strap too cold to be
worn for 10+ minutes is off the wrist, the heart rate it read there is deleted as noise, history
re-read later doesn't bring it back, and sleep detection doesn't read the still strap as sleep."""
import json, os, tempfile, time, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-off-"), "t.db")
import db, decode, sleep  # noqa: E402

T0 = time.mktime(time.strptime("2026-12-10 00:00", "%Y-%m-%d %H:%M"))


class TestOffWrist(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        self.c.executescript(decode.EXTRA)
        for t in ("strap_min", "offwrist", "ble_hr", "motion_min", "sync_state"):
            self.c.execute(f"DELETE FROM {t}")
        self.c.execute(sleep.SCHEMA)

    def tearDown(self):
        self.c.close()

    def minutes(self, a_min, b_min, temp, move=0.005):
        for m in range(a_min, b_min):
            t = T0 + m * 60
            self.c.execute("INSERT INTO strap_min(minute,n,temp_sum,temp_n,opt_a_sum,opt_b_sum,steps) VALUES(?,60,?,60,0,0,0)",
                           (t, temp * 60))
            self.c.execute("INSERT INTO motion_min(minute,move_sum,n) VALUES(?,?,60)", (t, move * 60))
            self.c.executemany("INSERT INTO ble_hr(ts,hr,rr_ms) VALUES(?,?,'')", [(t + s, 127) for s in range(0, 60, 2)])

    def test_cold_stretch_is_off_wrist_and_its_heart_rate_goes(self):
        self.minutes(0, 600, 190)                 # 10 h on the desk, at room temperature
        self.minutes(600, 700, 320, move=0.1)     # then worn
        n = decode.mark_cold(self.c)
        self.assertEqual(n, 600 * 30)
        off = self.c.execute("SELECT start, end FROM offwrist").fetchall()
        self.assertEqual(len(off), 1)
        self.assertLessEqual(off[0]["start"], T0)
        self.assertEqual(off[0]["end"], T0 + 600 * 60)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM ble_hr").fetchone()[0], 100 * 30)   # worn time kept
        self.assertEqual(json.loads(db.get_state(self.c, "cloud_hr_drop")), [[off[0]["start"], off[0]["end"]]])

    def test_cold_but_moving_is_worn(self):
        # a ride in the wind: the strap reads cold for an hour but moves all the time
        self.minutes(0, 60, 220, move=0.1)
        self.assertEqual(decode.mark_cold(self.c), 0)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM offwrist").fetchone()[0], 0)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM ble_hr").fetchone()[0], 60 * 30)

    def test_short_cool_spell_is_left_alone(self):
        self.minutes(0, 8, 240)                   # 8 minutes cool: not enough
        self.minutes(8, 60, 320)
        self.assertEqual(decode.mark_cold(self.c), 0)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM offwrist").fetchone()[0], 0)

    def test_seen_again_stays_one_stretch(self):
        self.minutes(0, 30, 190)
        decode.mark_cold(self.c)
        self.minutes(30, 60, 190)                 # still on the desk at the next drain
        decode.mark_cold(self.c, since=T0 + 20 * 60)
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM offwrist").fetchone()[0], 1)

    def test_still_strap_off_the_wrist_is_not_sleep(self):
        self.minutes(0, 600, 190)
        decode.mark_cold(self.c)
        self.assertIsNone(sleep.night(self.c, T0, now=T0 + 12 * 3600))


if __name__ == "__main__":
    unittest.main()
