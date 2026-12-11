#!/usr/bin/env python3
"""Tests for the phone's Resync: the Mac answers a request in D1 once, says when it picked it up,
and ignores requests that are old or already handled."""
import json, os, tempfile, time, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-resync-"), "t.db")
import db, dashboard  # noqa: E402


class FakeD1:
    """Just the meta table, through the same q() the real client has."""
    def __init__(self):
        self.meta, self.writes = {}, []

    def q(self, sql):
        if sql.startswith("SELECT value FROM meta"):
            k = sql.split("'")[1]
            return {"result": [{"results": [{"value": self.meta[k]}] if k in self.meta else []}]}
        k = sql.split("VALUES ('")[1].split("'")[0]
        v = sql.split("', '", 1)[1].rsplit("')", 1)[0].replace("''", "'")
        self.meta[k] = v
        self.writes.append((k, json.loads(v)))
        return {"result": [{"results": []}]}


class TestCloudResync(unittest.TestCase):
    def setUp(self):
        c = db.connect(); c.execute("DELETE FROM sync_state WHERE key = 'cloud_resync_done'"); c.commit(); c.close()
        self.d1 = FakeD1()
        self.runs = 0

    def run_sync(self):
        self.runs += 1
        return True, ["strap drained 12 stored frames", "done"]

    def ask(self, id_, age_s=0):
        self.d1.meta["sync_request"] = json.dumps({"id": id_, "ts": (time.time() - age_s) * 1000})

    def test_answers_a_request_once(self):
        self.ask("100")
        got = dashboard.cloud_resync_once(self.d1, self.run_sync, push=lambda: True)
        self.assertEqual(got, "100")
        self.assertEqual(self.d1.writes[0], ("sync_result", {"id": None, "picked": "100"}))   # picked up first
        res = json.loads(self.d1.meta["sync_result"])
        self.assertEqual((res["id"], res["ok"]), ("100", True))
        self.assertEqual(res["log"], ["Strap read: 12 stored records."])
        self.assertIsNone(dashboard.cloud_resync_once(self.d1, self.run_sync, push=lambda: True))
        self.assertEqual(self.runs, 1)

    def test_old_request_is_ignored(self):
        self.ask("200", age_s=dashboard.CLOUD_REQ_MAX_AGE_S + 60)
        self.assertIsNone(dashboard.cloud_resync_once(self.d1, self.run_sync, push=lambda: True))
        self.assertEqual((self.runs, self.d1.writes), (0, []))

    def test_failed_push_is_reported(self):
        self.ask("300")
        dashboard.cloud_resync_once(self.d1, self.run_sync, push=lambda: False)
        res = json.loads(self.d1.meta["sync_result"])
        self.assertFalse(res["ok"])
        self.assertIn("sending to the phone failed", res["log"][-1])

    def test_phone_log_keeps_only_plain_lines(self):
        log = ["=== collect ===", "strap is held by daemon.py (pid 1) — asking it to drain now",
               "Strava sync complete: 1 activities, 1 with heart rate", "BLE                  3123",
               "backup x: 7 rows -> /Users/me/whoop-tools/backups/w.db", "error: D1 failed at /Users/me/x.py"]
        self.assertEqual(dashboard.phone_log(log), ["Strap read by the always-on reader.", "Strava checked.",
                                                    "error: D1 failed at …"])

    def test_no_request_does_nothing(self):
        self.assertIsNone(dashboard.cloud_resync_once(self.d1, self.run_sync, push=lambda: True))


if __name__ == "__main__":
    unittest.main()
