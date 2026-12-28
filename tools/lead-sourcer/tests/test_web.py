import csv
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import BrowserPlaces, app
from fakes import RELEASE, listing, release


class WebSourcerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        fs = release(Path(directory.name), [[
            listing("p1", "Acme Plumbing", "+19012664630", "https://acmeplumb.com", "office@acmeplumb.com"),
            listing("p2", "Best Drains", "+19013001111", "https://bestdrains.com"),
        ]])
        places = patch("app.BrowserPlaces", side_effect=lambda **kwargs: BrowserPlaces(fs=fs, **kwargs))
        places.start()
        self.addCleanup(places.stop)
        self.client = app.test_client()
        self.form = {"region_type": "metro", "location": "Memphis", "industry": "plumbing", "grade": "A", "limit": "10"}

    def test_browser_entry_points(self):
        with self.client.get("/") as page:
            self.assertIn(b"Find business leads", page.data)
            self.assertEqual(page.headers["X-Robots-Tag"], "noindex, nofollow")
        catalog = self.client.get("/api/catalog").json
        self.assertIn({"id": "plumbing", "name": "Plumbing"}, catalog["industries"])

    def test_search_exports_real_apex_csv_for_filtered_results(self):
        response = self.client.post("/api/search", data={**self.form, "need_email": "on"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        data = response.json
        rows = list(csv.DictReader(io.StringIO(data["csv"])))
        self.assertEqual([row["Company Name"] for row in rows], ["Acme Plumbing"])
        self.assertEqual(data["summary"]["overture_release"], RELEASE)
        self.assertEqual(data["preview"][0]["phone"], "+19012664630")

    def test_exclusions_apply_to_the_current_search_only(self):
        upload = (io.BytesIO(b"Website\nacmeplumb.com\n"), "exclusions.csv")
        response = self.client.post("/api/search", data={**self.form, "exclusions": upload})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([lead["company"] for lead in response.json["preview"]], ["Best Drains"])
        next_run = self.client.post("/api/search", data=self.form)
        self.assertEqual(next_run.json["summary"]["leads"], 2)

    def test_invalid_limits_and_cross_site_requests_are_rejected(self):
        for limit in ("wat", "501", "-1"):
            with self.subTest(limit=limit):
                response = self.client.post("/api/search", data={**self.form, "limit": limit})
                self.assertEqual(response.status_code, 400)
        response = self.client.post("/api/search", data=self.form, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(response.status_code, 403)
