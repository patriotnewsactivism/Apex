"""A tiny Overture release on disk, shaped like the real one."""

from __future__ import annotations

from pathlib import Path

import pyarrow as pa
import pyarrow.fs as pafs
import pyarrow.parquet as pq

RELEASE = "2026-12-16.0"
S = pa.string()
NAMES = pa.struct([("primary", S)])
SCHEMA = pa.schema([
    ("id", S), ("confidence", pa.float64()), ("websites", pa.list_(S)), ("emails", pa.list_(S)),
    ("socials", pa.list_(S)), ("phones", pa.list_(S)),
    ("brand", pa.struct([("wikidata", S), ("names", NAMES)])),
    ("addresses", pa.list_(pa.struct([("freeform", S), ("locality", S), ("postcode", S), ("region", S), ("country", S)]))),
    ("names", NAMES), ("sources", pa.list_(pa.struct([("dataset", S), ("update_time", S)]))),
    ("operating_status", S), ("taxonomy", pa.struct([("primary", S), ("alternates", pa.list_(S))])),
    ("bbox", pa.struct([("xmin", pa.float64()), ("ymin", pa.float64()), ("xmax", pa.float64()), ("ymax", pa.float64())])),
])
MEMPHIS = (-90.0490, 35.1495)
NASHVILLE = (-86.7816, 36.1627)


def listing(id: str, name: str, phone: str | None = None, site: str | None = None, email: str | None = None,
            at: tuple[float, float] = MEMPHIS, city: str = "Memphis", state: str = "US-TN", zip: str = "38103",
            category: str = "plumbing", confidence: float = 0.92, status: str | None = "open", brand: str | None = None,
            country: str = "US", street: str = "1 Main St", socials: list[str] | None = None) -> dict:
    lon, lat = at
    return {
        "id": id, "confidence": confidence, "websites": [site] if site else None, "emails": [email] if email else None,
        "socials": socials, "phones": [phone] if phone else None,
        "brand": {"wikidata": None, "names": {"primary": brand}},
        "addresses": [{"freeform": street, "locality": city, "postcode": zip, "region": state, "country": country}],
        "names": {"primary": name},
        "sources": [{"dataset": "meta", "update_time": "2026-12-07T00:00:00.000Z"},
                    {"dataset": "Overture-signals", "update_time": "2026-12-11T00:00:00Z"}],
        "operating_status": status, "taxonomy": {"primary": category, "alternates": None},
        "bbox": {"xmin": lon, "ymin": lat, "xmax": lon, "ymax": lat},
    }


def release(root: Path, groups: list[list[dict]]) -> pafs.FileSystem:
    """Write one file with a row group per list and return a filesystem rooted above the bucket."""
    folder = root / "overturemaps-us-west-2" / "release" / RELEASE / "theme=places" / "type=place"
    folder.mkdir(parents=True)
    with pq.ParquetWriter(folder / "part-00000-test-c000.zstd.parquet", SCHEMA) as writer:
        for rows in groups:
            writer.write_table(pa.Table.from_pylist(rows, SCHEMA))
    return pafs.SubTreeFileSystem(str(root), pafs.LocalFileSystem())
