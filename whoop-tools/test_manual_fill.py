#!/usr/bin/env python3
"""Manual workouts (added in the app) filled from the strap (scores.fill_manual), and the time you
type read as your local time, not UTC (dashboard._parse_workout_body)."""
import datetime as dt, json, os, tempfile, time, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-manual-"), "t.db")
import dashboard, db, scores  # noqa: E402

A = 1_796_900_000          # a workout from A to A + 30 min, long finished
F = "%Y-%m-%dT%H:%M:%S.000Z"


def iso(ts):
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime(F)


class TestManualFill(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()
        for t in ("ble_hr", "ext_hr", "api_workout", "workout_zones"):
            self.c.execute(f"DELETE FROM {t}")

    def tearDown(self):
        self.c.rollback()
        self.c.close()

    def add(self, wid="manual:w1", raw=None, start=A, mins=30):
        db.upsert(self.c, "api_workout", {
            "id": wid, "start": iso(start), "end": iso(start + mins * 60), "sport_name": "swimming",
            "score_state": "SCORED", "source": "manual", "raw": json.dumps(raw or {"avg_hr": ""}), "zone_raw": "{}"})

    def strap(self, hr=150, a=A, b=A + 1800):
        self.c.executemany("INSERT INTO ble_hr(ts,hr,rr_ms) VALUES(?,?,'')", [(t, hr) for t in range(a, b)])

    def row(self):
        return self.c.execute("SELECT avg_hr, max_hr, strain FROM api_workout WHERE id='manual:w1'").fetchone()

    def test_fills_heart_rate_and_strain_from_the_strap(self):
        self.add()
        self.strap()
        got = scores.fill_manual(self.c, "manual:w1", now=A + 7200)
        self.assertIsNotNone(got)
        avg, top, strain = self.row()
        self.assertEqual((avg, top), (150, 150))
        self.assertGreater(strain, 0)

    def test_keeps_a_typed_average(self):
        self.add(raw={"avg_hr": "130"})
        self.strap()
        scores.fill_manual(self.c, "manual:w1", now=A + 7200)
        self.assertEqual(self.row()[0], 130)

    def test_nothing_while_going_or_without_the_strap(self):
        self.add()
        self.assertIsNone(scores.fill_manual(self.c, "manual:w1", now=A + 7200))      # no strap data
        self.strap(a=A, b=A + 600)
        self.assertIsNone(scores.fill_manual(self.c, "manual:w1", now=A + 7200))      # a third of it
        self.strap(a=A + 600, b=A + 1800)
        self.assertIsNone(scores.fill_manual(self.c, "manual:w1", now=A + 1200))      # still going
        self.assertIsNone(self.row()[2])

    def test_only_manual_workouts(self):
        db.upsert(self.c, "api_workout", {"id": "s1", "start": iso(A), "end": iso(A + 1800), "source": "strava"})
        self.strap()
        self.assertIsNone(scores.fill_manual(self.c, "s1", now=A + 7200))


class TestLocalTime(unittest.TestCase):
    def test_typed_time_is_local(self):
        old = os.environ.get("TZ")
        os.environ["TZ"] = "America/Sao_Paulo"      # UTC-3, no daylight saving
        time.tzset()
        try:
            row, err = dashboard._parse_workout_body({"sport": "swim", "date": "2026-01-15", "start_time": "12:15",
                                                      "duration": "0:38", "distance_km": "2"})
            self.assertIsNone(err)
            self.assertEqual(row["start"], "2026-01-15T15:15:00.000Z")
            self.assertEqual(row["end"], "2026-01-15T15:53:00.000Z")
        finally:
            if old is None:
                os.environ.pop("TZ", None)
            else:
                os.environ["TZ"] = old
            time.tzset()


if __name__ == "__main__":
    unittest.main()
