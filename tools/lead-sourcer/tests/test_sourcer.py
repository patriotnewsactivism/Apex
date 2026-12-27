import contextlib
import csv
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

from fakes import MEMPHIS, NASHVILLE, RELEASE, listing, release

from lead_sourcer import __main__ as cli
from lead_sourcer import apex, overture, sourcer
from lead_sourcer.ledger import Ledger, contact_key, keys_from_csv
from lead_sourcer.overture import Places
from lead_sourcer.regions import RegionError, parse
from lead_sourcer.sourcer import Options, industry_keys, run

GOOD = [
    listing("m1", "Acme Plumbing", "+19012664630", "http://acmeplumb.com", "office@acmeplumb.com"),
    listing("m2", "Best Drains", "+19013001111", "http://bestdrains.com", state="TN", zip="38104"),
    listing("m3", "Cool Air", "+19013002222", "http://coolair.com", category="hvac_service", zip="38105"),
    listing("m4", "Closed Pipes", "+19013003333", status="permanently_closed"),
    listing("m5", "Roto-Rooter", "+19013004444", "https://rotorooter.com/memphis"),
    listing("m6", "Pizza Place", "+19013005555", category="pizza_restaurant"),
    listing("m7", "Weak Pipes", "+19013006666", confidence=0.3, status=None, zip="38106"),
]
FAR = [listing("n1", "Music City Plumbing", "+16152001111", "http://musiccityplumb.com", at=NASHVILLE,
               city="Nashville", zip="37201")]
ABROAD = [listing("c1", "Maple Plumbing", "+14162001111", at=(-79.38, 43.65), city="Toronto", state="CA-ON", country="CA")]


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.fs = release(self.root / "s3", [GOOD, FAR, ABROAD])
        self.home, self.out = self.root / "home", self.root / "out"
        self.ledger = Ledger(self.home / "ledger.sqlite")
        self.addCleanup(self.ledger.close)

    def places(self) -> Places:
        return Places(home=self.home, fs=self.fs)

    def pull(self, spec="metro:Memphis", industries="plumbing", excluded=frozenset(), **options):
        places = self.places()
        return run(places, parse(spec, places), industry_keys(industries), Options(**options), self.ledger, self.out, excluded)


class Reading(Case):
    def test_newest_release_is_found(self):
        self.assertEqual(self.places().release, RELEASE)

    def test_only_map_sections_that_touch_the_region_are_downloaded(self):
        places = self.places()
        places.read(parse("metro:Memphis").boxes)
        self.assertEqual(places.downloaded_groups, 1)

    def test_a_second_industry_downloads_nothing(self):
        self.pull()
        self.assertEqual(self.pull(industries="hvac").summary["map_sections_downloaded"], 0)

    def test_a_stopped_download_carries_on_from_where_it_was(self):
        places = self.places()
        fetch = Places._fetch

        def broken(self, group):
            if group.index == 1:
                raise RuntimeError("line dropped")
            fetch(self, group)

        with mock.patch.object(Places, "_fetch", broken), mock.patch.object(overture, "WORKERS", 1):
            with self.assertRaises(RuntimeError):
                places.sync(parse("state:TN").boxes)
        again = self.places()
        again.sync(parse("state:TN").boxes)
        self.assertEqual(again.downloaded_groups, 1)

    def test_a_dropped_connection_is_retried(self):
        places = self.places()
        group = places.groups()[0]
        with mock.patch.object(places, "_read_group", side_effect=[OSError("reset"), places._read_group(group)]), \
                mock.patch.object(overture.time, "sleep"):
            places._fetch(group)
        self.assertEqual(places.downloaded_groups, 1)

    def test_listings_outside_the_us_are_left_out(self):
        table = self.places().read([(-180, 17, -60, 72)])
        self.assertNotIn("c1", table["id"].to_pylist())
        self.assertEqual(set(table["state"].to_pylist()), {"TN"})

    def test_overtures_own_rows_do_not_count_as_sources(self):
        row = self.places().read(parse("metro:Memphis").boxes).to_pylist()[0]
        self.assertEqual((row["datasets"], row["updated"]), (["meta"], "2026-12-07"))


class Running(Case):
    def test_a_name_outside_the_windows_alphabet_is_written_whole(self):
        # Files must be UTF-8 on every system, whatever its default is.
        with mock.patch.object(sourcer, "ATTRIBUTION", "Kākāʻako"):
            result = self.pull()
        self.assertIn("Kākāʻako", (result.folder / "summary.json").read_bytes().decode("utf-8"))

    def test_leads_and_what_was_left_out(self):
        result = self.pull()
        self.assertEqual([x.company for x in result.leads], ["Acme Plumbing", "Best Drains"])
        self.assertEqual(result.summary["dropped"], {"closed": 1, "chain or franchise": 1, "below grade B": 1})
        self.assertEqual(result.summary["listings"], 5)
        self.assertEqual(result.leads[0].county, "Shelby")

    def test_the_apex_file(self):
        result = self.pull()
        with (result.folder / "apex-import-001.csv").open(newline="", encoding="utf-8") as handle:
            rows = list(csv.DictReader(handle))
        self.assertEqual({k: rows[0][k] for k in ("Company Name", "Website", "Industry", "City", "Email", "Phone")}, {
            "Company Name": "Acme Plumbing", "Website": "acmeplumb.com", "Industry": "Plumbing", "City": "Memphis, TN",
            "Email": "office@acmeplumb.com", "Phone": "+19012664630"})
        self.assertEqual(rows[1]["Email"], "")
        self.assertIn("Overture Maps Foundation", json.loads((result.folder / "summary.json").read_text(encoding="utf-8"))["attribution"])

    def test_the_file_is_split_at_what_apex_accepts(self):
        with mock.patch.object(sourcer, "APEX_MAX_ROWS", 1):
            folder = self.pull().folder
        self.assertEqual(sorted(p.name for p in folder.glob("*.csv")), ["apex-import-001.csv", "apex-import-002.csv"])

    def test_nothing_is_handed_over_twice(self):
        self.pull()
        second = self.pull(industries="plumbing,hvac")
        self.assertEqual([x.company for x in second.leads], ["Cool Air"])
        self.assertIsNone(self.pull(spec="county:Shelby, TN").folder)
        self.assertEqual(len(self.pull(again=True).leads), 2)

    def test_a_forgotten_run_comes_up_again(self):
        first = self.pull()
        self.ledger.forget(first.run)
        self.assertEqual(len(self.pull().leads), 2)

    def test_blocked_contacts_never_come_out(self):
        self.ledger.block([contact_key("901-266-4630"), contact_key("https://bestdrains.com/")], "asked")
        self.assertEqual(self.pull(again=True).leads, [])

    def test_blocking_one_of_a_merged_business_blocks_the_business(self):
        self.fs = release(self.root / "s3b", [[
            listing("a", "Acme Plumbing", "+19012664630", "http://acmeplumb.com"),
            listing("b", "Acme Plumbing", "+19013009999", "http://acmeplumb.com", confidence=0.5)]])
        self.ledger.block([contact_key("901-300-9999")], "asked")
        self.assertEqual(self.pull().leads, [])

    def test_excluding_a_file(self):
        path = self.root / "have.csv"
        path.write_text("Lead ID,Company Name,Phone\n1,Acme,(901) 266-4630\n")
        self.assertEqual([x.company for x in self.pull(excluded=set(keys_from_csv(path))).leads], ["Best Drains"])

    def test_filters(self):
        self.assertEqual(len(self.pull(need_email=True, again=True).leads), 1)
        self.assertEqual(len(self.pull(limit=1, again=True).leads), 1)
        self.assertEqual(len(self.pull(grades="ABC", again=True).leads), 3)
        self.assertEqual(len(self.pull(keep_chains=True, again=True).leads), 3)

    def test_radius_finds_the_town_first(self):
        self.assertEqual(len(self.pull("near:Memphis, TN, 25mi").leads), 2)
        with self.assertRaises(RegionError):
            self.pull("near:Atlantis, TN, 25mi")

    def test_stopped_before_the_ledger_loses_nothing(self):
        with mock.patch.object(Ledger, "record", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.pull()
        self.assertEqual(len(self.pull().leads), 2)

    def test_stopped_after_the_ledger_finishes_next_time(self):
        with mock.patch.object(sourcer.os, "replace", wraps=sourcer.os.replace) as move:
            move.side_effect = lambda a, b: (_ for _ in ()).throw(KeyboardInterrupt()) if str(a).endswith(".partial") \
                else mock.DEFAULT
            with self.assertRaises(KeyboardInterrupt):
                self.pull()
        self.assertIsNone(self.pull().folder)
        self.assertEqual(len(list(self.out.glob("*/apex-import-001.csv"))), 1)
        self.assertEqual(list(self.out.glob("*.partial")), [])

    def test_a_name_cannot_run_as_a_spreadsheet_formula(self):
        self.assertEqual(sourcer._safe('=HYPERLINK("x")'), '\'=HYPERLINK("x")')
        self.assertEqual(sourcer._safe("+19012664630"), "+19012664630")
        self.assertEqual(sourcer._safe("+cmd|x"), "'+cmd|x")
        self.assertEqual(sourcer._safe(""), "")


class CommandLine(Case):
    def call(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(overture, "connect", return_value=self.fs), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(err):
            code = cli.main(["--home", str(self.home), *args])
        return code, out.getvalue(), err.getvalue()

    def test_pull_two_regions(self):
        code, out, _ = self.call("pull", "--region", "metro:Memphis", "--region", "city:Nashville, TN",
                                 "--industry", "plumbing", "--out", str(self.out))
        self.assertEqual(code, 0)
        self.assertIn("Memphis, TN-MS-AR: 2 leads", out)
        self.assertIn("Nashville, TN: 1 leads", out)

    def test_mistakes_are_explained(self):
        for args, words in ((["pull", "--region", "metro:Nope", "--industry", "hvac"], "No metro area"),
                            (["pull", "--region", "us", "--industry", "magic"], "Unknown industry"),
                            (["pull", "--region", "us", "--industry", "hvac", "--grade", "Z"], "--grade"),
                            (["block", "hello there"], "Nothing was blocked"),
                            (["forget", "nope"], "No run named")):
            code, _, err = self.call(*args)
            self.assertEqual(code, 1, args)
            self.assertIn(words, err)

    def test_blocking_from_a_file(self):
        path = self.root / "dnc.csv"
        path.write_text("9012664630\nbestdrains.com\n")
        self.assertIn("Blocked 2", self.call("block", str(path))[1])


class FakeApex(BaseHTTPRequestHandler):
    requests: list = []

    def answer(self, body: bytes, status: int = 200):
        self.send_response(status)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.headers["Authorization"] != "Bearer secret":
            return self.answer(b"{}", 401)
        if "suppressions" in self.path:
            return self.answer(json.dumps({"suppressions": [{"phoneE164": "+19013001111", "email": None}]}).encode())
        rejected = "status=rejected" in self.path
        self.answer(b"Lead ID,Company Name,Website,Email,Phone\r\n"
                    + (b"2,Cool Air,,,+19013002222" if rejected else b"1,Acme,acmeplumb.com,,"))

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.requests.append(body)
        rows = len(list(csv.reader(io.StringIO(body["csv"])))) - 1
        self.answer(json.dumps({"counts": {"created": rows, "updated": 0, "skipped": 0}}).encode())

    def log_message(self, *args):
        pass


class ApexHandoff(Case):
    def setUp(self):
        super().setUp()
        server = HTTPServer(("127.0.0.1", 0), FakeApex)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        FakeApex.requests = []
        self.url = f"http://127.0.0.1:{server.server_port}"
        self.apex = apex.Apex(self.url, "secret")
        self.quiet = lambda _m: None

    def test_sync_skips_what_apex_has_and_blocks_opt_outs(self):
        apex.sync(self.apex, self.ledger, self.home, self.quiet)
        self.assertEqual(self.pull(industries="plumbing,hvac").leads, [])
        self.assertEqual(self.ledger.blocked_count(), 1)

    def test_preview_then_commit_then_nothing_left(self):
        folder = self.pull().folder
        apex.send(self.apex, self.ledger, folder, False, self.quiet)
        self.assertEqual([r["commit"] for r in FakeApex.requests], [False])
        self.assertEqual(apex.send(self.apex, self.ledger, folder, True, self.quiet)["created"], 2)
        apex.send(self.apex, self.ledger, folder, True, self.quiet)
        self.assertEqual([r["commit"] for r in FakeApex.requests], [False, True])

    def test_someone_blocked_after_the_file_was_written_is_not_sent(self):
        folder = self.pull().folder
        self.ledger.block([contact_key("9012664630")], "asked")
        total = apex.send(self.apex, self.ledger, folder, True, self.quiet)
        self.assertEqual((total["created"], total["blocked"]), (1, 1))
        self.assertNotIn("Acme", FakeApex.requests[0]["csv"])

    def test_the_token_is_only_sent_over_https(self):
        with self.assertRaises(apex.ApexError):
            apex.Apex("http://apexwork.org", "secret")

    def test_a_wrong_token_is_explained(self):
        with self.assertRaisesRegex(apex.ApexError, "APEX_ADMIN_TOKEN"):
            apex.sync(apex.Apex(self.url, "wrong"), self.ledger, self.home, self.quiet)


if __name__ == "__main__":
    unittest.main()
