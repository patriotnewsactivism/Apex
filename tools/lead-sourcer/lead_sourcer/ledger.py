"""Remember which businesses were already handed over, and who must never be contacted."""

from __future__ import annotations

import csv
import sqlite3
from pathlib import Path
from typing import Iterable

from .clean import Lead, clean_phone, host_of, is_platform, site_domain

# Column names understood in an exclusion or do-not-contact file, including
# Apex's own lead export and suppression list.
PHONE_COLUMNS = {"phone", "phone number", "mobile", "contact phone", "phone e164", "phonee164", "contactphone"}
EMAIL_COLUMNS = {"email", "email address", "contact email", "contactemail"}
SITE_COLUMNS = {"website", "domain", "url", "company website"}


class Ledger:
    """A small SQLite file. One key per phone, website, email, listing id and name-in-ZIP."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, timeout=30)
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS seen (kind TEXT, value TEXT, run TEXT, PRIMARY KEY (kind, value)) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, leads INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP);
            CREATE TABLE IF NOT EXISTS blocked (kind TEXT, value TEXT, reason TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP,
                                                PRIMARY KEY (kind, value)) WITHOUT ROWID;
            """
        )

    def close(self) -> None:
        self.db.close()

    def __enter__(self) -> Ledger:
        return self

    def __exit__(self, *_error) -> None:
        self.close()

    # ── already handed over ─────────────────────────────────────────────────

    def was_seen(self, lead: Lead) -> bool:
        return any(self.db.execute("SELECT 1 FROM seen WHERE kind=? AND value=?", key).fetchone()
                   for key in lead.keys)

    def record(self, run: str, leads: Iterable[Lead]) -> None:
        leads = list(leads)
        with self.db:
            self.db.executemany("INSERT OR IGNORE INTO seen VALUES (?,?,?)",
                                [(kind, value, run) for lead in leads for kind, value in lead.keys])
            self.db.execute("INSERT OR REPLACE INTO runs (run, leads) VALUES (?,?)", (run, len(leads)))

    def has_run(self, run: str) -> bool:
        return self.db.execute("SELECT 1 FROM runs WHERE run=?", (run,)).fetchone() is not None

    def forget(self, run: str) -> int:
        with self.db:
            removed = self.db.execute("DELETE FROM runs WHERE run=?", (run,)).rowcount
            self.db.execute("DELETE FROM seen WHERE run=?", (run,))
        return removed

    def runs(self) -> list[tuple[str, int, str]]:
        return self.db.execute("SELECT run, leads, at FROM runs ORDER BY at").fetchall()

    # ── do not contact ──────────────────────────────────────────────────────

    def block(self, keys: Iterable[tuple[str, str]], reason: str) -> int:
        with self.db:
            before = self.db.total_changes
            self.db.executemany("INSERT OR IGNORE INTO blocked (kind, value, reason) VALUES (?,?,?)",
                                [(kind, value, reason) for kind, value in keys])
            return self.db.total_changes - before

    def blocked_count(self) -> int:
        return self.db.execute("SELECT count(*) FROM blocked").fetchone()[0]

    def is_blocked(self, lead: Lead) -> bool:
        """True when any listing merged into this lead is blocked, not only the one that was kept."""
        # Blocking a company's website also blocks mail to that company.
        keys = lead.keys + [("site", site_domain(value.rsplit("@", 1)[1])) for kind, value in lead.keys if kind == "email"]
        return any(self.db.execute("SELECT 1 FROM blocked WHERE kind=? AND value=?", key).fetchone() for key in keys)


def contact_key(text: str) -> tuple[str, str] | None:
    """Read one phone, email or website typed by a person."""
    value = text.strip()
    if "@" in value:
        return ("email", value.lower().removeprefix("mailto:"))
    phone = clean_phone(value) if sum(c.isdigit() for c in value) >= 10 else None
    if phone:
        return ("phone", phone)
    host = host_of(value)
    return ("site", site_domain(host)) if host and not is_platform(host) else None


def keys_from_csv(path: Path) -> list[tuple[str, str]]:
    """Every phone, email and website in a CSV. A file with no known heading is read as a plain list."""
    with path.open(newline="", encoding="utf-8-sig") as handle:
        rows = list(csv.reader(handle))
    if not rows:
        return []
    heads = [h.strip().lower().replace("_", " ") for h in rows[0]]
    known = {i for i, h in enumerate(heads) if h in PHONE_COLUMNS | EMAIL_COLUMNS | SITE_COLUMNS}
    if not known:
        found = [contact_key(cell) for row in rows for cell in row if cell.strip()]
    else:
        found = [contact_key(row[i]) for row in rows[1:] for i in known if i < len(row) and row[i].strip()]
    keys = [k for k in found if k]
    if not keys and any(cell.strip() for row in rows[1:] for cell in row):
        raise ValueError(f"{path} has no phone, email or website that could be read")
    return keys
