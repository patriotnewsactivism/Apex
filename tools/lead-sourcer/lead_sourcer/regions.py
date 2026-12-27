"""Turn "Memphis metro" or "Shelby County, TN" into an exact area.

Everything here is offline. County shapes come from the us-atlas package, a
redistribution of the Census Bureau's 2017 county boundaries. Metro areas are
the Census Bureau's March 2020 list of counties per metro area, the last one
that still matches those county codes in Connecticut.
"""

from __future__ import annotations

import gzip
import json
import math
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

import numpy as np

from .overture import Box, Places

DATA = Path(__file__).parent / "data"

STATES = {
    "01": ("AL", "Alabama"), "02": ("AK", "Alaska"), "04": ("AZ", "Arizona"), "05": ("AR", "Arkansas"),
    "06": ("CA", "California"), "08": ("CO", "Colorado"), "09": ("CT", "Connecticut"), "10": ("DE", "Delaware"),
    "11": ("DC", "District of Columbia"), "12": ("FL", "Florida"), "13": ("GA", "Georgia"), "15": ("HI", "Hawaii"),
    "16": ("ID", "Idaho"), "17": ("IL", "Illinois"), "18": ("IN", "Indiana"), "19": ("IA", "Iowa"),
    "20": ("KS", "Kansas"), "21": ("KY", "Kentucky"), "22": ("LA", "Louisiana"), "23": ("ME", "Maine"),
    "24": ("MD", "Maryland"), "25": ("MA", "Massachusetts"), "26": ("MI", "Michigan"), "27": ("MN", "Minnesota"),
    "28": ("MS", "Mississippi"), "29": ("MO", "Missouri"), "30": ("MT", "Montana"), "31": ("NE", "Nebraska"),
    "32": ("NV", "Nevada"), "33": ("NH", "New Hampshire"), "34": ("NJ", "New Jersey"), "35": ("NM", "New Mexico"),
    "36": ("NY", "New York"), "37": ("NC", "North Carolina"), "38": ("ND", "North Dakota"), "39": ("OH", "Ohio"),
    "40": ("OK", "Oklahoma"), "41": ("OR", "Oregon"), "42": ("PA", "Pennsylvania"), "44": ("RI", "Rhode Island"),
    "45": ("SC", "South Carolina"), "46": ("SD", "South Dakota"), "47": ("TN", "Tennessee"), "48": ("TX", "Texas"),
    "49": ("UT", "Utah"), "50": ("VT", "Vermont"), "51": ("VA", "Virginia"), "53": ("WA", "Washington"),
    "54": ("WV", "West Virginia"), "55": ("WI", "Wisconsin"), "56": ("WY", "Wyoming"), "72": ("PR", "Puerto Rico"),
}
STATE_CODE = {code: code for code, _ in STATES.values()} | {name.upper(): code for code, name in STATES.values()}
MILES_PER_DEGREE = 69.0


class RegionError(ValueError):
    """The region could not be understood. The message says what to type instead."""


@dataclass
class County:
    fips: str
    name: str
    state: str
    polygons: list[list[np.ndarray]]  # each polygon is an outer ring then its holes
    box: Box

    @property
    def label(self) -> str:
        return f"{self.name}, {self.state}"

    def contains(self, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
        inside = np.zeros(len(lon), dtype=bool)
        for rings in self.polygons:
            # Even-odd rule across the outer ring and its holes.
            hit = np.zeros(len(lon), dtype=bool)
            for ring in rings:
                hit ^= _in_ring(ring, lon, lat)
            inside |= hit
        return inside


def _in_ring(ring: np.ndarray, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    x1, y1 = ring[:-1, 0], ring[:-1, 1]
    x2, y2 = ring[1:, 0], ring[1:, 1]
    inside = np.zeros(len(lon), dtype=bool)
    for ax, ay, bx, by in zip(x1, y1, x2, y2):
        if ay == by:
            continue
        crosses = (ay > lat) != (by > lat)
        inside ^= crosses & (lon < (bx - ax) * (lat - ay) / (by - ay) + ax)
    return inside


@lru_cache(maxsize=1)
def counties() -> dict[str, County]:
    topo = json.loads(gzip.decompress((DATA / "counties.json.gz").read_bytes()))
    scale, move = topo["transform"]["scale"], topo["transform"]["translate"]
    arcs = [np.cumsum(np.array(arc), axis=0) * scale + move for arc in topo["arcs"]]

    def ring(indexes: list[int]) -> np.ndarray:
        parts = [arcs[i] if i >= 0 else arcs[~i][::-1] for i in indexes]
        return np.concatenate([parts[0]] + [p[1:] for p in parts[1:]])

    out = {}
    for shape in topo["objects"]["counties"]["geometries"]:
        state = STATES.get(shape["id"][:2])
        if not state or not shape.get("arcs"):
            continue
        polygons = [shape["arcs"]] if shape["type"] == "Polygon" else shape["arcs"]
        rings = [[ring(r) for r in polygon] for polygon in polygons]
        points = np.concatenate([r for polygon in rings for r in polygon])
        west, south = points.min(axis=0)
        east, north = points.max(axis=0)
        out[shape["id"]] = County(shape["id"], shape["properties"]["name"], state[0], rings,
                                  (float(west), float(south), float(east), float(north)))
    return out


@lru_cache(maxsize=1)
def metros() -> list[dict]:
    return json.loads((DATA / "metros.json").read_text(encoding="utf-8"))


@dataclass
class Region:
    """What to read, and exactly which listings count as inside."""

    kind: str
    label: str
    boxes: list[Box]
    counties: list[County] = field(default_factory=list)
    state: str | None = None
    city: str | None = None
    zips: tuple[str, ...] = ()
    center: tuple[float, float] | None = None
    miles: float = 0.0

    @property
    def slug(self) -> str:
        return re.sub(r"[^a-z0-9]+", "-", f"{self.kind}-{self.label}".lower()).strip("-")

    def contains(self, lon: np.ndarray, lat: np.ndarray, city: np.ndarray, state: np.ndarray,
                 zips: np.ndarray) -> np.ndarray:
        if self.kind == "us":
            return np.ones(len(lon), dtype=bool)
        if self.kind == "state":
            return state == self.state
        if self.kind == "city":
            want = city_key(self.city or "")
            return (state == self.state) & np.fromiter((city_key(c or "") == want for c in city), bool, len(city))
        if self.kind == "zip":
            return np.fromiter(((z or "")[:5] in self.zips for z in zips), bool, len(zips))
        if self.kind == "near":
            return miles_between(lon, lat, *self.center) <= self.miles
        inside = np.zeros(len(lon), dtype=bool)
        for county in self.counties:
            w, s, e, n = county.box
            maybe = np.flatnonzero((lon >= w) & (lon <= e) & (lat >= s) & (lat <= n) & ~inside)
            if len(maybe):
                inside[maybe] = county.contains(lon[maybe], lat[maybe])
        return inside


def city_key(value: str) -> str:
    text = re.sub(r"[^a-z0-9 ]", "", value.lower().replace("-", " "))
    text = re.sub(r"^(saint|st) ", "st ", text)
    text = re.sub(r"^(fort|ft) ", "ft ", text)
    text = re.sub(r"^(mount|mt) ", "mt ", text)
    return re.sub(r"\s+", " ", text).strip()


def miles_between(lon: np.ndarray, lat: np.ndarray, lon0: float, lat0: float) -> np.ndarray:
    a, b = np.radians(lat), math.radians(lat0)
    h = np.sin((a - b) / 2) ** 2 + np.cos(a) * math.cos(b) * np.sin(np.radians(lon - lon0) / 2) ** 2
    return 2 * 3958.8 * np.arcsin(np.sqrt(h))


HELP = ('Use one of: "us", "state:TN", "metro:Memphis", "county:Shelby, TN", "city:Memphis, TN", '
        '"near:Memphis, TN, 25mi", "zip:38103,38104". Run "regions <words>" to look up a metro or county name.')


def _state(text: str) -> str:
    code = STATE_CODE.get(text.strip().upper())
    if not code:
        raise RegionError(f'"{text.strip()}" is not a US state. {HELP}')
    return code


def _split_state(text: str) -> tuple[str, str]:
    name, _, state = text.rpartition(",")
    if not name.strip():
        raise RegionError(f'"{text.strip()}" needs a state, like "Memphis, TN". {HELP}')
    return name.strip(), _state(state)


def _state_counties(state: str) -> list[County]:
    return [c for c in counties().values() if c.state == state]


def parse(spec: str, places: Places | None = None) -> Region:
    """Resolve a region. Only "near" needs `places`, to find the middle of the town."""
    kind, _, rest = spec.strip().partition(":")
    kind, rest = kind.strip().lower(), rest.strip()
    if kind in ("us", "usa") and not rest:
        return Region("us", "us", [c.box for c in counties().values()])
    if kind == "state":
        code = _state(rest)
        return Region("state", code, [c.box for c in _state_counties(code)], state=code)
    if kind == "county":
        name, code = _split_state(rest)
        want = _county_key(name)
        found = [c for c in _state_counties(code) if _county_key(c.name) == want]
        if not found:
            raise RegionError(f'No county "{name}" in {code}. {HELP}')
        return Region("county", found[0].label, [c.box for c in found], counties=found)
    if kind == "metro":
        return _metro(rest)
    if kind == "city":
        name, code = _split_state(rest)
        return Region("city", f"{name}, {code}", [c.box for c in _state_counties(code)], state=code, city=name)
    if kind == "zip":
        zips = tuple(z for z in re.split(r"[,\s]+", rest) if z)
        if not zips or not all(re.fullmatch(r"\d{5}", z) for z in zips):
            raise RegionError(f'"{rest}" should be five-digit ZIP codes. {HELP}')
        # A ZIP code's first digit covers a few states; reading the cache for them is
        # cheap, but a nationwide download for one ZIP is not. Narrow by first three digits.
        states = {s for z in zips for s in _zip_states(z)}
        if not states:
            raise RegionError(f'"{rest}" is not a US ZIP code. {HELP}')
        return Region("zip", "-".join(zips[:5]), [c.box for s in states for c in _state_counties(s)], zips=zips)
    if kind == "near":
        return _near(rest, places)
    raise RegionError(f'"{spec}" is not a region. {HELP}')


def _county_key(name: str) -> str:
    text = city_key(name)
    return re.sub(r" (county|parish|borough|census area|municipality)$", "", text)


def _metro(text: str) -> Region:
    want = text.lower().strip()
    exact = [m for m in metros() if m["name"].lower() == want]
    # "Memphis" or "Memphis, TN" should find "Memphis, TN-MS-AR".
    name, _, state = want.partition(",")
    state = state.strip().upper()

    def fits(m: dict) -> bool:
        cities, _, states = m["name"].partition(",")
        return (name.strip() in [c.strip().lower() for c in re.split(r"[-/]+", cities)] or cities.lower() == name.strip()) \
            and (not state or state in states.strip().split("-"))

    found = exact or [m for m in metros() if fits(m)]
    if len(found) > 1:
        big = [m for m in found if m["kind"] == "metro"]
        found = big if len(big) == 1 else found
    if not found:
        raise RegionError(f'No metro area named "{text}". {HELP}')
    if len(found) > 1:
        raise RegionError(f'"{text}" fits more than one area: ' + "; ".join(m["name"] for m in found) + ". Add the state.")
    shapes = [counties()[c] for c in found[0]["counties"] if c in counties()]
    return Region("metro", found[0]["name"], [c.box for c in shapes], counties=shapes)


def _near(text: str, places: Places | None) -> Region:
    match = re.fullmatch(r"(.+?),\s*([A-Za-z .]+?)\s*,\s*(\d+(?:\.\d+)?)\s*(?:mi|miles?)?", text)
    if not match:
        raise RegionError(f'"{text}" should look like "Memphis, TN, 25mi". {HELP}')
    name, code, miles = match[1].strip(), _state(match[2]), float(match[3])
    if not 0 < miles <= 200:
        raise RegionError("The distance should be between 1 and 200 miles.")
    if places is None:
        raise RegionError("near: needs the listings to find the town")
    town = parse(f"city:{name}, {code}")
    table = places.read(town.boxes)
    lon, lat = table["lon"].to_numpy(), table["lat"].to_numpy()
    inside = town.contains(lon, lat, *(table[c].to_numpy(zero_copy_only=False) for c in ("city", "state", "zip")))
    if not inside.any():
        raise RegionError(f'No listings give "{name}, {code}" as their town, so its location is unknown. '
                          "Use a county or a larger town nearby.")
    lon0, lat0 = float(np.median(lon[inside])), float(np.median(lat[inside]))
    tall = miles / MILES_PER_DEGREE
    wide = tall / max(math.cos(math.radians(lat0)), 0.2)
    return Region("near", f"{name}, {code} {miles:g}mi", [(lon0 - wide, lat0 - tall, lon0 + wide, lat0 + tall)],
                  center=(lon0, lat0), miles=miles)


# First three ZIP digits to states, from the Postal Service's numbering. Only used
# to decide what to download, so a range that touches a neighbor state is harmless.
_ZIP3 = [
    (5, 5, "NY"), (6, 9, "PR"), (10, 27, "MA"), (28, 29, "RI"), (30, 38, "NH"), (39, 49, "ME"), (50, 59, "VT"),
    (60, 69, "CT"), (70, 89, "NJ"), (100, 149, "NY"), (150, 196, "PA"), (197, 199, "DE"), (200, 205, "DC"),
    (206, 219, "MD"), (201, 201, "VA"), (220, 246, "VA"), (247, 268, "WV"), (270, 289, "NC"), (290, 299, "SC"),
    (300, 319, "GA"), (398, 399, "GA"), (320, 349, "FL"), (350, 369, "AL"), (370, 385, "TN"), (386, 397, "MS"),
    (400, 427, "KY"), (430, 459, "OH"), (460, 479, "IN"), (480, 499, "MI"), (500, 528, "IA"), (530, 549, "WI"),
    (550, 567, "MN"), (570, 577, "SD"), (580, 588, "ND"), (590, 599, "MT"), (600, 629, "IL"), (630, 658, "MO"),
    (660, 679, "KS"), (680, 693, "NE"), (700, 714, "LA"), (716, 729, "AR"), (730, 749, "OK"), (733, 733, "TX"),
    (750, 799, "TX"), (885, 885, "TX"), (800, 816, "CO"), (820, 831, "WY"), (832, 838, "ID"), (840, 847, "UT"),
    (850, 865, "AZ"), (870, 884, "NM"), (889, 898, "NV"), (900, 961, "CA"), (967, 968, "HI"), (970, 979, "OR"),
    (980, 994, "WA"), (995, 999, "AK"),
]


def _zip_states(zip_code: str) -> list[str]:
    prefix = int(zip_code[:3])
    return [state for low, high, state in _ZIP3 if low <= prefix <= high]


def county_names(lon: np.ndarray, lat: np.ndarray, state: np.ndarray) -> list[str | None]:
    """The county each point is in, for labelling leads."""
    out: list[str | None] = [None] * len(lon)
    by_state: dict[str, list[County]] = {}
    for county in counties().values():
        by_state.setdefault(county.state, []).append(county)
    for code in {s for s in state if s}:
        rows = np.flatnonzero(state == code)
        for county in by_state.get(code, []):
            w, s, e, n = county.box
            maybe = rows[(lon[rows] >= w) & (lon[rows] <= e) & (lat[rows] >= s) & (lat[rows] <= n)]
            if len(maybe):
                for i in maybe[county.contains(lon[maybe], lat[maybe])]:
                    out[i] = county.name
    return out


def search(words: str) -> list[str]:
    """Names to use with metro: and county: that contain the words."""
    want = words.lower().split()
    hits = [f'metro:{m["name"]}' for m in metros() if all(w in m["name"].lower() for w in want)]
    hits += [f"county:{c.label}" for c in sorted(counties().values(), key=lambda c: (c.state, c.name))
             if all(w in f"{c.label} {c.state}".lower() for w in want)]
    return hits
