"""The Vercel browser entry point for Apex Lead Sourcer."""

import csv
import os
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from flask import Flask, jsonify, request

from lead_sourcer.ledger import Ledger, keys_from_csv
from lead_sourcer.overture import Places, overlaps
from lead_sourcer.regions import STATES, RegionError, metros, parse
from lead_sourcer.sourcer import IndustryError, Options, industries, industry_keys, run

MAX_RESULTS = 500
MAX_MAP_SECTIONS = 160
MAX_EXCLUSIONS_SIZE = 512 * 1024
REGION_TYPES = {"metro", "county", "state", "city", "zip", "near"}

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_EXCLUSIONS_SIZE + 16 * 1024


class BrowserPlaces(Places):
    def sync(self, boxes):
        boxes = tuple(boxes)
        if sum(overlaps(group, boxes) for group in self.groups()) > MAX_MAP_SECTIONS:
            raise RegionError("This area is too large for one browser run. Try a metro area or county.")
        return super().sync(boxes)


@app.after_request
def set_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    )
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/catalog")
def catalog():
    return jsonify(
        industries=[{"id": key, "name": key.replace("-", " ").title()} for key in industries()],
        states=[{"id": code, "name": name} for code, name in STATES.values()],
        metros=[metro["name"] for metro in metros() if metro["kind"] == "metro"],
        max_results=MAX_RESULTS,
    )


@app.errorhandler(413)
def file_too_large(_error):
    return jsonify(error="The exclusion CSV must be 512 KB or smaller."), 413


@app.post("/api/search")
def search():
    # A cross-site form must not trigger a job under the operator's Vercel session.
    if request.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
        return jsonify(error="Open Lead Sourcer before starting a search."), 403

    kind = request.form.get("region_type", "")
    location = request.form.get("location", "").strip()
    if kind not in REGION_TYPES or not 1 <= len(location) <= 120:
        return jsonify(error="Select a region type and enter a valid location."), 400
    if kind == "zip" and len(re.split(r"[,\s]+", location)) > 5:
        return jsonify(error="Enter up to five ZIP codes per search."), 400
    grade = request.form.get("grade", "AB")
    limit = request.form.get("limit", type=int)
    if grade not in {"A", "AB", "ABC"} or limit is None or not 1 <= limit <= MAX_RESULTS:
        return jsonify(error=f"Choose a grade and a result limit from 1 to {MAX_RESULTS}."), 400

    raw_industries = request.form.getlist("industry")
    if not raw_industries or len(raw_industries) > 6 or any(key not in industries() for key in raw_industries):
        return jsonify(error="Select one to six industries."), 400
    keys = industry_keys(",".join(raw_industries))
    options = Options(grade, limit, request.form.get("need_email") == "on", request.form.get("need_website") == "on")
    spec = f"{kind}:{location}"
    try:
        region = None if kind == "near" else parse(spec)
        with TemporaryDirectory(prefix="apex-lead-sourcer-") as folder:
            home = Path(folder)
            exclusions = read_exclusions(home)
            places = BrowserPlaces(release=os.getenv("LEAD_SOURCER_RELEASE") or None, home=home)
            if region is None:
                region = parse(spec, places)
            with Ledger(home / "ledger.sqlite") as ledger:
                ledger.block(exclusions, "Uploaded exclusion list")
                result = run(places, region, keys, options, ledger, home / "exports")
            csv_text = (result.folder / "apex-import-001.csv").read_text(encoding="utf-8") if result.folder else ""
            preview = [
                {"company": lead.company, "industry": lead.industry, "place": lead.place,
                 "phone": lead.phone, "email": lead.email, "grade": lead.grade}
                for lead in result.leads[:30]
            ]
            response = jsonify(filename=f"apex-leads-{region.slug[:60]}.csv", csv=csv_text,
                               summary=result.summary, preview=preview)
            if len(response.data) > 4_000_000:
                return jsonify(error="This export is too large. Try a smaller result limit."), 413
            return response
    except (RegionError, IndustryError) as error:
        return jsonify(error=str(error).split(" Use one of:", 1)[0]), 400
    except (RuntimeError, OSError):
        app.logger.exception("Lead search failed while reading Overture data")
        return jsonify(error="The listings could not be loaded. Try again or choose a smaller area."), 503


def read_exclusions(home):
    upload = request.files.get("exclusions")
    if not upload or not upload.filename:
        return []
    content = upload.stream.read(MAX_EXCLUSIONS_SIZE + 1)
    if len(content) > MAX_EXCLUSIONS_SIZE:
        raise RegionError("The exclusion CSV must be 512 KB or smaller.")
    path = home / "exclusions.csv"
    path.write_bytes(content)
    try:
        return keys_from_csv(path)
    except (ValueError, csv.Error) as error:
        raise RegionError("Use a UTF-8 CSV with a phone, email, or website column.") from error
