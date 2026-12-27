"""Run one region and a set of industries from listings to finished lead files."""

from __future__ import annotations

import csv
import json
import os
import re
import shutil
import time
from collections import Counter
from dataclasses import asdict, dataclass, field
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Callable

import numpy as np

from .clean import DATA, Lead, merge_duplicates, to_lead
from .ledger import Ledger
from .overture import Places
from .regions import Region, county_names

APEX_MAX_ROWS = 5000  # POST /api/leads/import refuses more
ATTRIBUTION = ("Business listings (c) Overture Maps Foundation, overturemaps.org, with data from Meta, Microsoft, "
               "BrightQuery and other contributors under CDLA Permissive 2.0, and from Foursquare under Apache 2.0.")
APEX_COLUMNS = [
    "Company Name", "Website", "Industry", "City", "Email", "Phone",
    "Street Address", "ZIP Code", "County", "Lead Grade", "Listing Confidence", "Seen Open", "Listing Updated",
    "Locations Found", "Facebook Page", "Business Type", "Listing Sources", "Overture ID", "Overture Release", "Notes",
]


class IndustryError(ValueError):
    pass


@lru_cache(maxsize=1)
def industries() -> dict[str, dict]:
    found = json.loads((DATA / "industries.json").read_text(encoding="utf-8"))
    return {k: v for k, v in found.items() if not k.startswith("_")}


def industry_keys(text: str) -> list[str]:
    keys = [re.sub(r"[\s_]+", "-", k.strip().lower()) for k in text.split(",") if k.strip()]
    unknown = [k for k in keys if k not in industries()]
    if unknown or not keys:
        raise IndustryError(f"Unknown industry: {', '.join(unknown) or '(none)'}. "
                            f"Known: {', '.join(industries())}. Add one in lead_sourcer/data/industries.json.")
    return list(dict.fromkeys(keys))


@dataclass
class Options:
    grades: str = "AB"
    limit: int | None = None
    need_email: bool = False
    need_website: bool = False
    keep_chains: bool = False
    again: bool = False


@dataclass
class Result:
    run: str
    folder: Path | None
    leads: list[Lead]
    summary: dict = field(default_factory=dict)


def collect(places: Places, region: Region, keys: list[str], options: Options) -> tuple[list[Lead], dict]:
    """Everything up to the ledger: read, filter, clean and merge."""
    # A listing goes to the first industry asked for that covers its category.
    rules: dict[str, tuple[str, re.Pattern | None]] = {}
    for key in keys:
        spec = industries()[key]
        words = spec.get("not_name")
        blocked = re.compile(r"\b(" + "|".join(map(re.escape, words)) + r")\b") if words else None
        for category in spec["categories"]:
            rules.setdefault(category, (spec["apex"], blocked))
    table = places.read(region.boxes, rules)
    columns = [table[c].to_numpy(zero_copy_only=False) for c in ("lon", "lat", "city", "state", "zip")]
    inside = np.flatnonzero(region.contains(*columns)) if table.num_rows else np.array([], dtype=int)
    table = table.take(inside)
    listings = table.num_rows
    reasons: Counter[str] = Counter()
    leads: list[Lead] = []
    for batch in table.to_batches(max_chunksize=20_000):
        for row in batch.to_pylist():
            lead, reason = to_lead(row, *rules[row["category"]], places.release, options.keep_chains)
            reasons[reason] += 1
            if lead:
                leads.append(lead)
    del table, columns, reasons["kept"]
    leads, merged = merge_duplicates(leads)
    dropped = dict(reasons.most_common())
    if merged:
        dropped["duplicate listing of the same business"] = merged
    return leads, {"listings": listings, "businesses": len(leads), "dropped": dropped}


def run(places: Places, region: Region, keys: list[str], options: Options, ledger: Ledger, out: Path,
        excluded: set[tuple[str, str]] = frozenset(), lookup: tuple[float, int] = (0.0, 0)) -> Result:
    """`lookup` is the seconds and downloads already spent on finding the region."""
    started = time.monotonic() - lookup[0]
    before = places.downloaded_groups - lookup[1]
    finish_interrupted(out, ledger)
    leads, summary = collect(places, region, keys, options)
    dropped = summary["dropped"]

    def keep(test: Callable[[Lead], bool], reason: str) -> None:
        nonlocal leads
        kept = [lead for lead in leads if test(lead)]
        if len(kept) != len(leads):
            dropped[reason] = len(leads) - len(kept)
        leads = kept

    keep(lambda x: not ledger.is_blocked(x), "on the do-not-contact list")
    keep(lambda x: x.grade in options.grades, f"below grade {max(options.grades)}")
    if options.need_email:
        keep(lambda x: bool(x.email), "no email")
    if options.need_website:
        keep(lambda x: bool(x.website), "no website")
    if excluded:
        keep(lambda x: excluded.isdisjoint(x.keys), "already in the file you excluded")
    if not options.again:
        keep(lambda x: not ledger.was_seen(x), "handed over in an earlier run")
    if options.limit is not None and len(leads) > options.limit:
        dropped["over the limit you set"] = len(leads) - options.limit
        leads = leads[:options.limit]

    if leads:
        # Counties are only worked out for the leads that are kept.
        names = county_names(np.array([x.lon for x in leads]), np.array([x.lat for x in leads]),
                             np.array([x.state for x in leads], dtype=object))
        for lead, name in zip(leads, names):
            lead.county = name

    summary.update({
        "region": region.label, "region_kind": region.kind, "industries": keys, "overture_release": places.release,
        "leads": len(leads), "by_grade": dict(sorted(Counter(x.grade for x in leads).items())),
        "by_industry": dict(Counter(x.industry for x in leads).most_common()),
        "with_phone": sum(1 for x in leads if x.phone), "with_website": sum(1 for x in leads if x.website),
        "with_email": sum(1 for x in leads if x.email),
        "options": asdict(options), "map_sections_downloaded": places.downloaded_groups - before,
        "seconds": round(time.monotonic() - started, 1), "attribution": ATTRIBUTION,
    })
    if not leads:
        return Result("", None, [], summary)
    name = run_name(out, region, keys, ledger)
    folder = write(out, name, leads, summary, ledger)
    return Result(name, folder, leads, summary)


def run_name(out: Path, region: Region, keys: list[str], ledger: Ledger) -> str:
    label = "-".join(keys) if len(keys) <= 3 else f"{len(keys)}-industries"
    base = f"{date.today().isoformat()}_{region.slug[:60]}_{label}"
    name, n = base, 2
    while (out / name).exists() or ledger.has_run(name):
        name, n = f"{base}_{n}", n + 1
    return name


def write(out: Path, name: str, leads: list[Lead], summary: dict, ledger: Ledger) -> Path:
    """Write the files, then mark the leads as handed over, then show the folder.

    The order matters. Stopped before the ledger entry, the next run starts over
    and loses nothing. Stopped after it, finish_interrupted() completes the move.
    """
    partial, final = out / f"{name}.partial", out / name
    if partial.exists():
        shutil.rmtree(partial)
    partial.mkdir(parents=True)
    files = []
    for part, start in enumerate(range(0, len(leads), APEX_MAX_ROWS), 1):
        path = partial / f"apex-import-{part:03d}.csv"
        with path.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.writer(handle)
            writer.writerow(APEX_COLUMNS)
            writer.writerows(apex_row(lead) for lead in leads[start:start + APEX_MAX_ROWS])
        files.append(path.name)
    with (partial / "leads.jsonl").open("w", encoding="utf-8") as handle:
        for lead in leads:
            row = asdict(lead)
            del row["keys"]
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    summary["apex_files"] = files
    (partial / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    ledger.record(name, leads)
    os.replace(partial, final)
    return final


def finish_interrupted(out: Path, ledger: Ledger) -> None:
    for partial in out.glob("*.partial") if out.exists() else []:
        name = partial.name.removesuffix(".partial")
        if ledger.has_run(name) and not (out / name).exists():
            os.replace(partial, out / name)


def apex_row(lead: Lead) -> list[str]:
    cells = [
        lead.company, lead.website, lead.industry, lead.place, lead.email, lead.phone,
        lead.street, lead.zip, lead.county, lead.grade, f"{lead.confidence:.2f}", "yes" if lead.confirmed_open else "",
        lead.updated, lead.locations if lead.locations > 1 else "", lead.facebook, lead.category.replace("_", " "),
        ", ".join(lead.sources), lead.id, lead.release, "; ".join(lead.notes),
    ]
    return [_safe(str(c)) if c is not None else "" for c in cells]


def _safe(cell: str) -> str:
    """Listing text is written by strangers; do not let a spreadsheet run it as a formula."""
    if cell and cell[0] in "=@\t\r" or (cell[:1] in ("+", "-") and not re.fullmatch(r"[+-][\d.]+", cell)):
        return "'" + cell
    return cell
