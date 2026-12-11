#!/usr/bin/env python3
"""The body data form (POST /api/body) and the Calories tile on Home (home.calories)."""
import os, tempfile, unittest

os.environ["WHOOP_DB"] = os.path.join(tempfile.mkdtemp(prefix="whoop-body-"), "t.db")
import db, dashboard, home  # noqa: E402


class TestBody(unittest.TestCase):
    def setUp(self):
        self.app = dashboard.app.test_client()
        c = db.connect(); c.execute("DELETE FROM api_profile"); c.commit(); c.close()

    def post(self, body, header=True):
        return self.app.post("/api/body", json=body, headers={"X-Vitals": "1"} if header else {})

    def test_needs_the_app_header(self):
        self.assertEqual(self.post({"sex": "male"}, header=False).status_code, 403)

    def test_saves_and_reports_whats_missing(self):
        r = self.post({"sex": "female", "weight_kg": "61.5"})
        self.assertEqual(r.get_json(), {"ok": False, "missing": ["height_cm", "birth_year"]})
        r = self.post({"height_cm": "168", "birth_year": "1994"})
        self.assertTrue(r.get_json()["ok"])

    def test_rejects_out_of_range(self):
        r = self.post({"weight_kg": "900"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("weight_kg", r.get_json()["error"])

    def test_tile_asks_for_setup_then_shows_kcal(self):
        c = db.connect()
        self.assertTrue(home.calories(c, {})["setup"])
        self.post({"sex": "male", "weight_kg": "70", "height_cm": "175", "birth_year": "1995"})
        k = home.calories(c, {"kilojoule": 4184.0 * 2})
        self.assertEqual(k, {"value": 2000, "active": None, "setup": False, "why": None})
        self.assertFalse(home.calories(c, {"energy_why": "too little worn time"})["setup"])
        c.close()


if __name__ == "__main__":
    unittest.main()
