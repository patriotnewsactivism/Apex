"""Read US business listings straight from the public Overture Maps bucket.

Overture publishes the whole world's places as 16 Parquet files (about 13 GB) in
a public bucket that needs no account or key. Each file is split into roughly
500 row groups, and the footer of each file says which rectangle of the map each
row group covers. So a region is read by fetching only the row groups that
overlap it: about 10 MB for a metro and 75 MB for a state.

Every row group that is read is saved, trimmed to US businesses and the columns
a lead needs. That cache is also what makes a run resumable: a stopped run
starts again at the first row group it has not saved, and the next industry in
the same region downloads nothing.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Callable, Iterable, NamedTuple

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.fs as pafs
import pyarrow.parquet as pq

BUCKET = "overturemaps-us-west-2"
REGION = "us-west-2"
# Bump when the cached columns change, so an old cache is never misread.
CACHE_VERSION = "v1"
WORKERS = 12
ATTEMPTS = 4

COLUMNS = [
    "id", "confidence", "websites", "emails", "socials", "phones",
    "brand.wikidata", "brand.names.primary", "addresses", "names.primary",
    "sources.list.element.dataset", "sources.list.element.update_time",
    "operating_status", "taxonomy.primary", "taxonomy.alternates.list.element",
    "bbox.xmin", "bbox.ymin",
]
COUNTRIES = pa.array(["US", "PR"])

Box = tuple[float, float, float, float]  # west, south, east, north


class Group(NamedTuple):
    part: str
    index: int
    rows: int
    west: float
    south: float
    east: float
    north: float


def cache_root() -> Path:
    return Path(os.environ.get("LEAD_SOURCER_HOME", Path.home() / ".lead-sourcer"))


def connect() -> pafs.S3FileSystem:
    return pafs.S3FileSystem(anonymous=True, region=REGION, connect_timeout=20, request_timeout=60)


def latest_release(s3: pafs.FileSystem) -> str:
    names = [i.base_name for i in s3.get_file_info(pafs.FileSelector(f"{BUCKET}/release"))]
    dated = sorted(n for n in names if re.fullmatch(r"\d{4}-\d{2}-\d{2}\.\d+", n))
    if not dated:
        raise RuntimeError("Overture lists no release in its public bucket")
    return dated[-1]


def overlaps(g: Group, boxes: Iterable[Box]) -> bool:
    return any(g.west <= e and g.east >= w and g.south <= n and g.north >= s for w, s, e, n in boxes)


class Places:
    """One Overture release, read through the local cache."""

    def __init__(self, release: str | None = None, home: Path | None = None,
                 fs: pafs.FileSystem | None = None, log: Callable[[str], None] = lambda _m: None):
        self.home = home or cache_root()
        self._fs = fs
        self.log = log
        self.release = release or latest_release(self.fs)
        self.dir = self.home / "cache" / CACHE_VERSION / self.release
        self.dir.mkdir(parents=True, exist_ok=True)
        self._footers: dict[str, pq.FileMetaData] = {}
        self._footer_lock = threading.Lock()
        self.downloaded_groups = 0
        self._groups: list[Group] | None = None

    @property
    def fs(self) -> pafs.FileSystem:
        if self._fs is None:
            self._fs = connect()
        return self._fs

    @property
    def prefix(self) -> str:
        return f"{BUCKET}/release/{self.release}/theme=places/type=place"

    # ── which row groups cover which part of the map ────────────────────────

    def groups(self) -> list[Group]:
        if self._groups is None:
            index = self.dir / "row-groups.json"
            if index.exists():
                self._groups = [Group(*row) for row in json.loads(index.read_text())]
            else:
                self._groups = self._read_index()
                _write_atomic(index, json.dumps(self._groups))
        return self._groups

    def _read_index(self) -> list[Group]:
        files = sorted(i.path for i in self.fs.get_file_info(pafs.FileSelector(self.prefix))
                       if i.path.endswith(".parquet"))
        if not files:
            raise RuntimeError(f"Overture release {self.release} has no places files. "
                               "Old releases are removed after about two months; leave --release off to use the newest.")

        def one(path: str) -> list[Group]:
            with self.fs.open_input_file(path) as source:
                meta = pq.read_metadata(source)
            col = {meta.row_group(0).column(i).path_in_schema: i for i in range(meta.num_columns)}
            out = []
            for g in range(meta.num_row_groups):
                rg = meta.row_group(g)
                stat = lambda name: rg.column(col[name]).statistics  # noqa: E731
                out.append(Group(path.rsplit("/", 1)[1], g, rg.num_rows, stat("bbox.xmin").min,
                                 stat("bbox.ymin").min, stat("bbox.xmax").max, stat("bbox.ymax").max))
            return out

        with ThreadPoolExecutor(8) as pool:
            return [g for groups in pool.map(one, files) for g in groups]

    # ── reading ─────────────────────────────────────────────────────────────

    def _cache_file(self, g: Group) -> Path:
        return self.dir / f"{g.part.split('-')[1]}-{g.index:04d}.parquet"

    def _fetch(self, g: Group) -> None:
        target = self._cache_file(g)
        if target.exists():
            return
        for attempt in range(1, ATTEMPTS + 1):
            try:
                table = self._read_group(g)
                break
            except OSError as error:
                if attempt == ATTEMPTS:
                    raise RuntimeError(f"Could not read {g.part} row group {g.index} after {ATTEMPTS} tries: {error}. "
                                       "Run the same command again to carry on from here.") from error
                time.sleep(2 ** attempt)
        partial = target.with_suffix(f".{threading.get_ident()}.tmp")
        pq.write_table(flatten(table), partial, compression="zstd")
        os.replace(partial, target)
        self.downloaded_groups += 1

    def _read_group(self, g: Group) -> pa.Table:
        # The footer is shared, but each read opens its own file: a reader keeps
        # every byte it has fetched, so a long-lived one grows without limit.
        path = f"{self.prefix}/{g.part}"
        with self._footer_lock:
            if g.part not in self._footers:
                with self.fs.open_input_file(path) as source:
                    self._footers[g.part] = pq.read_metadata(source)
        with self.fs.open_input_file(path) as source:
            reader = pq.ParquetFile(source, metadata=self._footers[g.part], pre_buffer=True)
            return reader.read_row_group(g.index, columns=COLUMNS, use_threads=False)

    def sync(self, boxes: Iterable[Box]) -> list[Path]:
        """Make sure every listing inside the boxes is in the cache."""
        boxes = list(boxes)
        wanted = [g for g in self.groups() if overlaps(g, boxes)]
        missing = [g for g in wanted if not self._cache_file(g).exists()]
        if missing:
            self.log(f"Downloading {len(missing)} of {len(wanted)} map sections from Overture {self.release}")
            with ThreadPoolExecutor(WORKERS) as pool:
                futures = [pool.submit(self._fetch, g) for g in missing]
                try:
                    for done, future in enumerate(as_completed(futures), 1):
                        future.result()
                        if done % 100 == 0:
                            self.log(f"  {done} of {len(missing)}")
                except BaseException:
                    for future in futures:
                        future.cancel()
                    raise
        return [self._cache_file(g) for g in wanted]

    def read(self, boxes: Iterable[Box], categories: Iterable[str] | None = None) -> pa.Table:
        """All cached US listings overlapping the boxes, optionally by category.

        A box is a coarse filter. The caller decides exactly what is inside a region.
        """
        paths = self.sync(boxes)
        wanted = pa.array(sorted(categories)) if categories is not None else None

        def one(path: Path) -> pa.Table:
            table = pq.read_table(path)
            return table if wanted is None else table.filter(pc.is_in(table["category"], value_set=wanted))

        if not paths:
            return flatten_schema().empty_table()
        with ThreadPoolExecutor(8) as pool:
            return pa.concat_tables(pool.map(one, paths))


def _write_atomic(path: Path, text: str) -> None:
    partial = path.with_suffix(".tmp")
    partial.write_text(text)
    os.replace(partial, path)


def flatten_schema() -> pa.Schema:
    strings = pa.list_(pa.string())
    return pa.schema([
        ("id", pa.string()), ("name", pa.string()), ("category", pa.string()), ("alternates", strings),
        ("confidence", pa.float64()), ("status", pa.string()), ("phones", strings), ("websites", strings),
        ("emails", strings), ("socials", strings), ("brand", pa.string()), ("street", pa.string()),
        ("city", pa.string()), ("state", pa.string()), ("zip", pa.string()), ("lon", pa.float64()),
        ("lat", pa.float64()), ("datasets", strings), ("updated", pa.string()),
    ])


def flatten(table: pa.Table) -> pa.Table:
    """Trim a raw row group to US listings with a flat row per business."""
    table = table.filter(pc.greater(pc.list_value_length(table["addresses"]), 0)).combine_chunks()
    address = pc.list_element(table["addresses"], 0)
    keep = pc.is_in(pc.struct_field(address, "country"), value_set=COUNTRIES)
    table = table.filter(keep).combine_chunks()
    address = pc.list_element(table["addresses"], 0)
    brand = pc.coalesce(pc.struct_field(table["brand"], ["names", "primary"]),
                        pc.struct_field(table["brand"], "wikidata"))
    datasets, updated = [], []
    # Overture adds rows of its own to the source list; they are not evidence of
    # where the listing came from, and their date is the release date.
    for sources in table["sources"].to_pylist():
        real = [s for s in sources or [] if not (s["dataset"] or "").startswith("Overture")]
        datasets.append(sorted({s["dataset"] for s in real if s["dataset"]}))
        updated.append(max((s["update_time"] or "" for s in real), default="")[:10] or None)
    schema = flatten_schema()
    columns = {
        "id": table["id"],
        "name": pc.struct_field(table["names"], "primary"),
        "category": pc.struct_field(table["taxonomy"], "primary"),
        "alternates": pc.struct_field(table["taxonomy"], "alternates"),
        "confidence": table["confidence"],
        "status": table["operating_status"],
        "phones": table["phones"], "websites": table["websites"], "emails": table["emails"],
        "socials": table["socials"], "brand": brand,
        "street": pc.struct_field(address, "freeform"),
        "city": pc.struct_field(address, "locality"),
        # The same release writes both "US-TX" and "TX".
        "state": pc.replace_substring_regex(pc.struct_field(address, "region"), "^[A-Z]{2}-", ""),
        "zip": pc.struct_field(address, "postcode"),
        "lon": pc.struct_field(table["bbox"], "xmin"),
        "lat": pc.struct_field(table["bbox"], "ymin"),
        "datasets": pa.array(datasets, pa.list_(pa.string())),
        "updated": pa.array(updated, pa.string()),
    }
    return pa.table([columns[f.name].cast(f.type) for f in schema], schema=schema)
