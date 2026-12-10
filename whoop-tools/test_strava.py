#!/usr/bin/env python3
"""Tests for strava_sync.py: activity mapping, dedupe, token refresh, 429 handling,
zone storage, stream fallback, and dashboard manual workout endpoints."""
import json, os, tempfile, time, unittest
from unittest.mock import patch, MagicMock

os.environ.setdefault("WHOOP_DB", os.path.join(tempfile.mkdtemp(prefix="whoop-strava-"), "t.db"))

import db
import strava_sync


def _make_activity(id=1, sport_type="Swim", elapsed=3600, distance=2000.0,
                   avg_hr=135.0, max_hr=175.0, kj=800.0, suffer=55):
    return {
        "id": id,
        "sport_type": sport_type,
        "type": sport_type,
        "start_date": "2026-01-15T08:00:00Z",
        "elapsed_time": elapsed,
        "distance": distance,
        "average_heartrate": avg_hr,
        "max_heartrate": max_hr,
        "kilojoules": kj,
        "calories": None,
        "suffer_score": suffer,
    }


class TestMapping(unittest.TestCase):
    def test_basic_mapping(self):
        a = _make_activity()
        row = strava_sync._map_activity(a)
        self.assertEqual(row["id"], "strava:1")
        self.assertEqual(row["source"], "strava")
        self.assertEqual(row["sport_name"], "Swim")
        self.assertEqual(row["distance_m"], 2000.0)
        self.assertEqual(row["avg_hr"], 135.0)
        self.assertEqual(row["max_hr"], 175.0)
        self.assertEqual(row["kilojoule"], 800.0)
        self.assertEqual(row["suffer_score"], 55)
        self.assertIsNone(row["strain"])
        self.assertEqual(row["start"], "2026-01-15T08:00:00Z")
        self.assertIsNotNone(row["end"])

    def test_calories_fallback_when_no_kj(self):
        a = _make_activity(kj=None)
        a["calories"] = 500
        row = strava_sync._map_activity(a)
        self.assertAlmostEqual(row["kilojoule"], 500 * 4.184, places=2)

    def test_no_hr_sensor_gives_null(self):
        a = _make_activity(avg_hr=None, max_hr=None)
        row = strava_sync._map_activity(a)
        self.assertIsNone(row["avg_hr"])
        self.assertIsNone(row["max_hr"])

    def test_sport_type_fallback(self):
        a = _make_activity()
        a.pop("sport_type")
        row = strava_sync._map_activity(a)
        self.assertEqual(row["sport_name"], "Swim")   # falls back to 'type'

    def test_end_computed_from_elapsed(self):
        a = _make_activity(elapsed=7200)
        row = strava_sync._map_activity(a)
        # start 08:00, +2h = 10:00
        self.assertIn("T10:00:00", row["end"])


class TestDedupe(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()

    def tearDown(self):
        self.c.execute("DELETE FROM api_workout")
        self.c.commit()
        self.c.close()

    def test_upsert_same_id_does_not_duplicate(self):
        row = strava_sync._map_activity(_make_activity(id=42))
        db.upsert(self.c, "api_workout", row)
        db.upsert(self.c, "api_workout", row)  # second upsert
        self.c.commit()
        n = self.c.execute("SELECT COUNT(*) n FROM api_workout WHERE id='strava:42'").fetchone()["n"]
        self.assertEqual(n, 1)

    def test_whoop_and_strava_overlap_keep_both(self):
        """WHOOP and Strava rows for the same session keep both rows."""
        whoop_row = {
            "id": "99", "start": "2026-01-15T08:00:00Z", "end": "2026-01-15T09:00:00Z",
            "sport_name": "swimming", "score_state": "SCORED", "strain": 10.5,
            "avg_hr": 140.0, "max_hr": 170.0, "kilojoule": 700.0, "distance_m": 1800.0,
            "zone_raw": "{}", "source": "whoop", "suffer_score": None, "raw": "{}", "notes": None,
        }
        strava_row = strava_sync._map_activity(_make_activity(id=55))
        db.upsert(self.c, "api_workout", whoop_row)
        db.upsert(self.c, "api_workout", strava_row)
        self.c.commit()
        n = self.c.execute("SELECT COUNT(*) n FROM api_workout").fetchone()["n"]
        self.assertEqual(n, 2)


class TestTokenRefresh(unittest.TestCase):
    def test_access_token_uses_refresh_when_expired(self):
        tokens = {
            "access_token": "OLD",
            "refresh_token": "REFRESH",
            "expires_at": time.time() - 10,  # expired
            "obtained_at": time.time() - 10,
        }
        new_tokens = {
            "access_token": "NEW",
            "refresh_token": "REFRESH2",
            "expires_at": time.time() + 3600,
        }
        mock_resp = MagicMock()
        mock_resp.json.return_value = new_tokens
        mock_resp.raise_for_status = lambda: None

        with tempfile.NamedTemporaryFile(suffix=".json", delete=False, mode="w") as f:
            json.dump(tokens, f)
            fname = f.name
        lock_file = fname + ".lock"
        orig_tokens = strava_sync.TOKENS
        try:
            strava_sync.TOKENS = fname
            # patch env to provide client creds
            with patch.object(strava_sync, "env", return_value={"STRAVA_CLIENT_ID": "CID", "STRAVA_CLIENT_SECRET": "CSEC"}):
                with patch("requests.post", return_value=mock_resp) as mock_post:
                    tok = strava_sync.access_token()
            self.assertEqual(tok, "NEW")
            mock_post.assert_called_once()
        finally:
            strava_sync.TOKENS = orig_tokens
            for p in (fname, fname + ".tmp", lock_file):
                try: os.unlink(p)
                except FileNotFoundError: pass

    def test_access_token_no_refresh_when_fresh(self):
        tokens = {
            "access_token": "CURRENT",
            "refresh_token": "REF",
            "expires_at": time.time() + 3600,
            "obtained_at": time.time(),
        }
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False, mode="w") as f:
            json.dump(tokens, f)
            fname = f.name
        lock_file = fname + ".lock"
        orig_tokens = strava_sync.TOKENS
        try:
            strava_sync.TOKENS = fname
            with patch("requests.post") as mock_post:
                tok = strava_sync.access_token()
            self.assertEqual(tok, "CURRENT")
            mock_post.assert_not_called()
        finally:
            strava_sync.TOKENS = orig_tokens
            for p in (fname, fname + ".tmp", lock_file):
                try: os.unlink(p)
                except FileNotFoundError: pass


class TestRateLimitHandling(unittest.TestCase):
    def test_429_raises_rate_limit_stop(self):
        resp_429 = MagicMock()
        resp_429.status_code = 429
        resp_429.headers = {"X-RateLimit-Reset": "10"}
        resp_429.raise_for_status.side_effect = None

        orig_tokens = strava_sync.TOKENS
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False, mode="w") as f:
            json.dump({"access_token": "T", "expires_at": time.time() + 3600, "obtained_at": time.time()}, f)
            fname = f.name
        lock_file = fname + ".lock"
        strava_sync.TOKENS = fname
        try:
            with patch("requests.get", return_value=resp_429):
                with patch.object(strava_sync, "access_token", return_value="T"):
                    with patch("time.sleep"):  # don't actually sleep
                        with self.assertRaises(strava_sync._RateLimitStop):
                            strava_sync.get("/test", tries=1)
        finally:
            strava_sync.TOKENS = orig_tokens
            for p in (fname, fname + ".tmp", lock_file):
                try: os.unlink(p)
                except FileNotFoundError: pass


class TestZoneStorage(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()

    def tearDown(self):
        self.c.execute("DELETE FROM workout_zones")
        self.c.execute("DELETE FROM zones")
        self.c.commit()
        self.c.close()

    def test_store_and_retrieve_zones(self):
        strava_sync._store_workout_zones(self.c, "strava:99", {1: 60, 2: 120, 3: 90, 4: 30, 5: 10}, "api")
        self.c.commit()
        rows = self.c.execute("SELECT zone, seconds, method FROM workout_zones WHERE workout_id='strava:99' ORDER BY zone").fetchall()
        self.assertEqual(len(rows), 5)
        self.assertEqual(rows[0]["zone"], 1)
        self.assertEqual(rows[0]["seconds"], 60)
        self.assertEqual(rows[0]["method"], "api")

    def test_latest_zones_returns_most_recent(self):
        z1 = {"heart_rate": {"zones": [{"min": 0, "max": 115}, {"min": 115, "max": 152}]}}
        z2 = {"heart_rate": {"zones": [{"min": 0, "max": 120}]}}
        self.c.execute("INSERT INTO zones(fetched_at, source, raw) VALUES(?,?,?)",
                       ("2026-01-01T00:00:00Z", "strava", json.dumps(z1)))
        self.c.execute("INSERT INTO zones(fetched_at, source, raw) VALUES(?,?,?)",
                       ("2026-01-02T00:00:00Z", "strava", json.dumps(z2)))
        self.c.commit()
        latest = strava_sync._latest_zones(self.c)
        self.assertEqual(len(latest["heart_rate"]["zones"]), 1)

    def test_zone_for_hr_returns_correct_zone(self):
        zones = [{"min": 0, "max": 115}, {"min": 115, "max": 152}, {"min": 152, "max": 162},
                 {"min": 162, "max": 174}, {"min": 174, "max": 220}]
        self.assertEqual(strava_sync._zone_for_hr(100, zones), 1)
        self.assertEqual(strava_sync._zone_for_hr(130, zones), 2)
        self.assertEqual(strava_sync._zone_for_hr(180, zones), 5)

    def test_compute_zones_from_streams_fallback(self):
        zones = [{"min": 0, "max": 115}, {"min": 115, "max": 152}, {"min": 152, "max": 162},
                 {"min": 162, "max": 174}, {"min": 174, "max": 220}]
        stream_data = {
            "heartrate": {"data": [100, 130, 130, 165, 180]},
            "time": {"data": [0, 1, 2, 3, 4]},
        }
        with patch.object(strava_sync, "get", return_value=stream_data):
            with patch.object(strava_sync, "access_token", return_value="T"):
                zone_secs, method = strava_sync._compute_zones_from_streams(1, zones)
        self.assertEqual(method, "streams")
        self.assertIn(1, zone_secs)
        self.assertIn(2, zone_secs)
        self.assertEqual(zone_secs[2], 2)   # time[1..2] = 1s each
        self.assertEqual(zone_secs[4], 1)   # time[3] = 1s in Z4


class TestHeartRateSync(unittest.TestCase):
    def setUp(self):
        self.c = db.connect()

    def tearDown(self):
        for t in ("ext_hr", "workout_zones", "zones", "api_workout"):
            self.c.execute(f"DELETE FROM {t}")
        self.c.commit()
        self.c.close()

    def test_store_hr_stream_absolute_and_replaces(self):
        strava_sync._store_hr_stream(self.c, "strava:7", 1000.0, [0, 1, 5], [120, 0, 300])
        rows = self.c.execute("SELECT ts, hr FROM ext_hr ORDER BY ts").fetchall()
        self.assertEqual([(r[0], r[1]) for r in rows], [(1000.0, 120)])   # 0 and 300 bpm dropped
        strava_sync._store_hr_stream(self.c, "strava:7", 1000.0, [0, 2], [110, 115])
        self.assertEqual(self.c.execute("SELECT COUNT(*) FROM ext_hr").fetchone()[0], 2)

    def test_watermark_backfills_connector_import(self):
        db.upsert(self.c, "api_workout", {"id": "strava:1", "start": "2026-12-01T10:00:00", "source": "strava",
                                          "raw": json.dumps({"imported_via": "strava-connector-once"})})
        import datetime as dt
        oldest = dt.datetime.fromisoformat("2026-12-01T10:00:00").timestamp()
        self.assertAlmostEqual(strava_sync._watermark(self.c), oldest - 86400, delta=1)
        db.upsert(self.c, "api_workout", strava_sync._map_activity(_make_activity(id=9)))
        synced = dt.datetime.fromisoformat("2026-01-15T08:00:00+00:00").timestamp()
        self.assertAlmostEqual(strava_sync._watermark(self.c), synced - 1, delta=1)

    def test_sync_saves_hr_and_zones_from_one_stream_call(self):
        a = _make_activity(id=77); a["has_heartrate"] = True
        zones = {"heart_rate": {"zones": [{"min": 0, "max": 115}, {"min": 115, "max": 152}, {"min": 152, "max": 162},
                                          {"min": 162, "max": 174}, {"min": 174, "max": -1}]}}
        stream = {"heartrate": {"data": [100, 130, 170]}, "time": {"data": [0, 1, 2]}}
        calls = []
        def fake_get(path, params=None, tries=5):
            calls.append(path)
            if path == "/athlete/zones": return zones
            if path.endswith("/streams"): return stream
            if path == "/athlete/activities": return [a] if params.get("page") == 1 else []
            raise AssertionError(path)
        with patch.object(strava_sync, "get", side_effect=fake_get), \
             patch.object(strava_sync.os.path, "exists", return_value=True):
            strava_sync.sync()
        c = db.connect()
        self.assertEqual(c.execute("SELECT COUNT(*) FROM ext_hr WHERE workout_id='strava:77'").fetchone()[0], 3)
        self.assertEqual(c.execute("SELECT SUM(seconds) FROM workout_zones WHERE workout_id='strava:77'").fetchone()[0], 3)
        c.close()
        self.assertEqual(sum(p.endswith("/streams") for p in calls), 1)
        self.assertNotIn("/activities/77/zones", calls)


    def test_stray_samples_and_pauses_are_not_zone_time(self):
        zones = strava_sync._hr_zones_from_strava({"heart_rate": {"zones": [
            {"min": 0, "max": 115}, {"min": 115, "max": 152}, {"min": 152, "max": 162},
            {"min": 162, "max": 174}, {"min": 174, "max": -1}]}})
        # a 600 s activity: a 300 s pause, and one sample stamped six days later
        t, hr = strava_sync._clean_stream([0, 1, 2, 302, 303, 529178], [130, 130, 130, 130, 130, 130], 600)
        self.assertEqual(t, [0, 1, 2, 302, 303])
        self.assertEqual(sum(strava_sync._zones_from_samples(t, hr, zones).values()), 1 + 1 + 1 + 10 + 1)

    def test_rezone_rebuilds_from_stored_heart_rate(self):
        row = strava_sync._map_activity(_make_activity(id=5, elapsed=600))
        db.upsert(self.c, "api_workout", row)
        st = strava_sync._start_ts(row)
        self.c.executemany("INSERT INTO ext_hr(ts,hr,source,workout_id) VALUES(?,?,?,?)",
                           [(st + i, 130, "strava", "strava:5") for i in range(5)] + [(st + 529178, 130, "strava", "strava:5")])
        self.c.execute("INSERT INTO zones(source, raw, fetched_at) VALUES('strava', ?, 1)", (json.dumps({"heart_rate": {"zones": [
            {"min": 0, "max": 115}, {"min": 115, "max": 152}, {"min": 152, "max": 162},
            {"min": 162, "max": 174}, {"min": 174, "max": -1}]}}),))
        self.c.execute("INSERT INTO workout_zones(workout_id,zone,seconds,method) VALUES('strava:5',2,529182,'streams')")
        self.c.commit()
        strava_sync.rezone()
        c = db.connect()
        self.assertEqual(c.execute("SELECT COUNT(*) FROM ext_hr WHERE workout_id='strava:5'").fetchone()[0], 5)
        self.assertEqual(c.execute("SELECT SUM(seconds) FROM workout_zones WHERE workout_id='strava:5'").fetchone()[0], 5)
        c.close()

    def test_run_details_save_calories_once(self):
        db.upsert(self.c, "api_workout", strava_sync._map_activity(_make_activity(id=8, sport_type="Run")))
        self.c.execute("DELETE FROM strava_detail")
        self.c.commit()
        calls = []
        def fake_get(path, params=None, tries=5):
            calls.append(path)
            return {"calories": 512.0, "total_elevation_gain": 40.0, "best_efforts": [{"name": "1K"}]}
        with patch.object(strava_sync, "get", side_effect=fake_get):
            self.assertEqual(strava_sync.fetch_details(self.c), 1)
            self.assertEqual(strava_sync.fetch_details(self.c), 0)          # already fetched
        self.assertEqual(calls, ["/activities/8"])
        self.assertEqual(tuple(self.c.execute("SELECT calories, elevation_m FROM strava_detail").fetchone()), (512.0, 40.0))
        self.c.execute("DELETE FROM strava_detail"); self.c.commit()


class TestDashboardWorkoutEndpoints(unittest.TestCase):
    def setUp(self):
        self._orig_db = db.DB_PATH
        self._tmp = tempfile.mkdtemp(prefix="whoop-wo-")
        db.DB_PATH = os.path.join(self._tmp, "t.db")
        import dashboard
        dashboard.DEMO = False
        self.client = dashboard.app.test_client()
        self.dashboard = dashboard

    def tearDown(self):
        db.DB_PATH = self._orig_db

    def _post(self, body):
        import json as j
        return self.client.post("/api/workout", headers={"X-Vitals": "1"},
                                data=j.dumps(body), content_type="application/json")

    def test_add_swim(self):
        r = self._post({"sport": "swim", "date": "2026-01-15", "start_time": "08:00",
                        "duration": "1:00", "distance_km": "1.5"})
        self.assertEqual(r.status_code, 201)
        j = r.get_json()
        self.assertTrue(j["id"].startswith("manual:"))

    def test_add_gym(self):
        r = self._post({"sport": "gym", "date": "2026-01-15", "start_time": "09:00",
                        "duration": "0:45"})
        self.assertEqual(r.status_code, 201)

    def test_missing_distance_for_swim_returns_400(self):
        r = self._post({"sport": "swim", "date": "2026-01-15", "start_time": "08:00",
                        "duration": "1:00"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("distance_km", r.get_json()["error"])

    def test_future_date_returns_400(self):
        r = self._post({"sport": "gym", "date": "2099-01-01", "start_time": "08:00",
                        "duration": "1:00"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("future", r.get_json()["error"])

    def test_zero_duration_returns_400(self):
        r = self._post({"sport": "gym", "date": "2026-01-15", "start_time": "08:00",
                        "duration": "0:00"})
        self.assertEqual(r.status_code, 400)

    def test_bad_sport_returns_400(self):
        r = self._post({"sport": "yoga", "date": "2026-01-15", "start_time": "08:00",
                        "duration": "1:00"})
        self.assertEqual(r.status_code, 400)

    def test_missing_header_returns_403(self):
        import json as j
        r = self.client.post("/api/workout", data=j.dumps({}), content_type="application/json")
        self.assertEqual(r.status_code, 403)

    def test_delete_manual_workout(self):
        r = self._post({"sport": "gym", "date": "2026-01-10", "start_time": "07:00",
                        "duration": "0:30"})
        wid = r.get_json()["id"]
        dr = self.client.delete(f"/api/workout/{wid}", headers={"X-Vitals": "1"})
        self.assertEqual(dr.status_code, 200)

    def test_delete_non_manual_returns_403(self):
        dr = self.client.delete("/api/workout/strava:123", headers={"X-Vitals": "1"})
        self.assertEqual(dr.status_code, 403)

    def test_put_manual_workout(self):
        r = self._post({"sport": "gym", "date": "2026-01-10", "start_time": "07:00",
                        "duration": "0:30"})
        wid = r.get_json()["id"]
        import json as j
        pr = self.client.put(f"/api/workout/{wid}", headers={"X-Vitals": "1"},
                             data=j.dumps({"sport": "gym", "date": "2026-01-10",
                                           "start_time": "07:30", "duration": "1:00"}),
                             content_type="application/json")
        self.assertEqual(pr.status_code, 200)

    def test_put_non_manual_returns_403(self):
        import json as j
        pr = self.client.put("/api/workout/strava:99", headers={"X-Vitals": "1"},
                             data=j.dumps({}), content_type="application/json")
        self.assertEqual(pr.status_code, 403)

    def test_demo_db_blocks_post(self):
        self.dashboard.DEMO = True
        try:
            r = self._post({"sport": "gym", "date": "2026-01-10", "start_time": "07:00",
                            "duration": "0:30"})
            self.assertEqual(r.status_code, 409)
        finally:
            self.dashboard.DEMO = False


if __name__ == "__main__":
    unittest.main()
