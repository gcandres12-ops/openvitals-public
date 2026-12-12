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

    def test_strava_with_a_heart_rate_sensor_keeps_its_own(self):
        db.upsert(self.c, "api_workout", {"id": "s1", "start": iso(A), "end": iso(A + 1800), "source": "strava",
                                          "avg_hr": 140, "raw": json.dumps({"has_heartrate": True, "average_heartrate": 140})})
        self.strap()
        self.assertIsNone(scores.fill_manual(self.c, "s1", now=A + 7200))
        self.assertEqual(self.c.execute("SELECT avg_hr FROM api_workout WHERE id='s1'").fetchone()[0], 140)

    def test_strava_without_a_sensor_gets_the_strap_and_keeps_power_calories(self):
        db.upsert(self.c, "api_workout", {"id": "s2", "start": iso(A), "end": iso(A + 1800), "source": "strava",
                                          "kilojoule": 5000.0, "raw": json.dumps({"has_heartrate": False, "kilojoules": 1200.0})})
        self.strap(hr=140)
        got = scores.fill_manual(self.c, "s2", now=A + 7200)
        self.assertEqual(got["avg_hr"], 140)
        self.assertGreater(got["strain"], 0)
        self.assertEqual(self.c.execute("SELECT kilojoule FROM api_workout WHERE id='s2'").fetchone()[0], 5000.0)

    def test_strava_without_power_reads_strap_energy_as_energy(self):
        # filled from the strap, the kilojoule is energy burned: shown / 4.184, not as pedal work
        db.upsert(self.c, "api_workout", {"id": "s3", "source": "strava", "kilojoule": 4184.0,
                                          "raw": json.dumps({"has_heartrate": False})})
        kcal = self.c.execute(f"SELECT {db.WORKOUT_KCAL_SQL} FROM api_workout WHERE id='s3'").fetchone()[0]
        self.assertAlmostEqual(kcal, 1000.0)
        db.upsert(self.c, "api_workout", {"id": "s4", "source": "strava", "kilojoule": 1200.0,
                                          "raw": json.dumps({"kilojoules": 1200.0})})
        self.assertEqual(self.c.execute(f"SELECT {db.WORKOUT_KCAL_SQL} FROM api_workout WHERE id='s4'").fetchone()[0], 1200.0)

    def test_other_sources_are_left_alone(self):
        db.upsert(self.c, "api_workout", {"id": "w9", "start": iso(A), "end": iso(A + 1800), "source": "whoop"})
        self.strap()
        self.assertIsNone(scores.fill_manual(self.c, "w9", now=A + 7200))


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
