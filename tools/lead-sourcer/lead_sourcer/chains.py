"""Rebuild the national list of chain websites. Run it when a new year's worth of releases has gone by."""

from __future__ import annotations

import gzip
import json

import pyarrow as pa
import pyarrow.compute as pc

from .clean import DATA, _platforms
from .overture import Places
from .regions import parse

# A family firm with a dozen offices is still a prospect. A site that twenty
# separate phone numbers call their own is a franchise, a national brand or a
# call-center network posing as local shops.
MIN_PHONES = 20


def refresh(places: Places) -> int:
    table = places.read(parse("us").boxes).select(["websites", "phones"])
    table = table.filter(pc.and_(pc.greater(pc.list_value_length(table["websites"]), 0),
                                 pc.greater(pc.list_value_length(table["phones"]), 0)))
    site = pc.utf8_lower(pc.list_element(table["websites"], 0))
    domain = pc.struct_field(pc.extract_regex(
        site, r"^(?:https?://)?(?:[^/?#:]*\.)?(?P<d>[^/?#:.]+\.[a-z0-9-]+)(?:[/?#:]|$)"), "d")
    counts = pa.table({"domain": domain, "phone": pc.list_element(table["phones"], 0)}) \
        .group_by("domain").aggregate([("phone", "count_distinct")])
    counts = counts.filter(pc.greater_equal(counts["phone_count_distinct"], MIN_PHONES)).to_pylist()
    shared, builders = _platforms()
    found = {r["domain"]: r["phone_count_distinct"] for r in counts
             if r["domain"] and r["domain"] not in shared and r["domain"] not in builders}
    body = json.dumps(dict(sorted(found.items())), separators=(",", ":")).encode()
    with gzip.GzipFile(DATA / "chains.json.gz", "wb", 9, mtime=0) as out:
        out.write(body)
    return len(found)
