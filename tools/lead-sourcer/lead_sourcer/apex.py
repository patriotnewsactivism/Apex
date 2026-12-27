"""Hand leads to a running Apex, and learn from it what it already has.

Uses Apex's own import, export and suppression endpoints. Nothing here sends a
message or places a call.
"""

from __future__ import annotations

import csv
import io
import json
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

from .ledger import EMAIL_COLUMNS, PHONE_COLUMNS, SITE_COLUMNS, Ledger, contact_key, keys_from_csv

ROWS_PER_REQUEST = 5000  # the most the import takes; it reads the whole lead table each time, so fewer is faster
EXPORT_LIMIT = 250_000
SUPPRESSION_LIMIT = 500


class ApexError(RuntimeError):
    pass


class Apex:
    def __init__(self, url: str | None = None, token: str | None = None):
        self.url = (url or os.environ.get("APEX_URL", "")).rstrip("/")
        self.token = token or os.environ.get("APEX_ADMIN_TOKEN", "")
        if not self.url or not self.token:
            raise ApexError("Set APEX_URL and APEX_ADMIN_TOKEN in the environment first.")
        if not self.url.startswith("https://") and not self.url.startswith(("http://localhost", "http://127.0.0.1")):
            raise ApexError("APEX_URL must start with https://, or the admin token would travel unprotected.")

    def call(self, path: str, body: dict | None = None) -> tuple[bytes, dict]:
        request = urllib.request.Request(
            f"{self.url}/api{path}", data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=900) as response:
                return response.read(), dict(response.headers.items())
        except urllib.error.HTTPError as error:
            detail = error.read()[:300].decode(errors="replace")
            hint = " Check APEX_ADMIN_TOKEN." if error.code == 401 else ""
            raise ApexError(f"Apex answered {error.code} to {path}: {detail}{hint}") from error
        except urllib.error.URLError as error:
            raise ApexError(f"Could not reach Apex at {self.url}: {error.reason}") from error


def sync(apex: Apex, ledger: Ledger, home: Path, log: Callable[[str], None] = print) -> None:
    """Mark every business and opt-out Apex already holds, so runs skip them."""
    # The export leaves rejected leads out unless they are asked for by name.
    for status in ("", "rejected"):
        body, _ = apex.call(f"/leads/export?reachable=false&verified=false&limit={EXPORT_LIMIT}"
                            + (f"&status={status}" if status else ""))
        path = home / "apex-export.csv"
        path.write_bytes(body)
        try:
            keys = keys_from_csv(path) if body.count(b"\n") else []
        finally:
            path.unlink()
        with ledger.db:
            ledger.db.executemany("INSERT OR IGNORE INTO seen VALUES (?,?,'apex')", keys)
        log(f"Apex {status or 'active'} leads: {len(keys)} phones, websites and emails will be skipped")
    body, _ = apex.call("/send-safeguard/suppressions")
    rows = json.loads(body).get("suppressions", [])
    keys = [("phone", r["phoneE164"]) for r in rows if r.get("phoneE164")]
    keys += [("email", r["email"].lower()) for r in rows if r.get("email")]
    added = ledger.block(keys, "opted out in Apex")
    log(f"Apex opt-outs: {len(rows)} read, {added} new on the do-not-contact list")
    if len(rows) >= SUPPRESSION_LIMIT:
        log(f"Apex only lists its newest {SUPPRESSION_LIMIT} opt-outs, so older ones may be missing here. "
            "Apex still checks its full list before it sends.")


def send(apex: Apex, ledger: Ledger, folder: Path, commit: bool, log: Callable[[str], None] = print) -> dict:
    """Preview, or with commit write, a finished run into Apex's lead list."""
    files = sorted(folder.glob("apex-import-*.csv"))
    if not files:
        raise ApexError(f"{folder} has no apex-import files")
    release = json.loads((folder / "summary.json").read_text(encoding="utf-8"))["overture_release"]
    done_file = folder / "apex-imported.json"
    done = set(json.loads(done_file.read_text())) if done_file.exists() else set()
    total = {"created": 0, "updated": 0, "skipped": 0, "blocked": 0}
    for path in files:
        with path.open(newline="", encoding="utf-8") as handle:
            head, *rows = list(csv.reader(handle))
        contact = [i for i, h in enumerate(head) if h.lower() in PHONE_COLUMNS | EMAIL_COLUMNS | SITE_COLUMNS]
        for start in range(0, len(rows), ROWS_PER_REQUEST):
            batch = f"{path.name}:{start}"
            if commit and batch in done:
                log(f"{batch} was already imported")
                continue
            # Someone may have opted out since the file was written.
            chunk = [r for r in rows[start:start + ROWS_PER_REQUEST]
                     if not _blocked(ledger, [contact_key(r[i]) for i in contact if r[i]])]
            total["blocked"] += len(rows[start:start + ROWS_PER_REQUEST]) - len(chunk)
            if not chunk:
                continue
            text = io.StringIO()
            csv.writer(text).writerows([head, *chunk])
            answer = json.loads(apex.call("/leads/import", {
                "csv": text.getvalue(), "provider": f"overture-{release}", "commit": commit})[0])
            for key in ("created", "updated", "skipped"):
                total[key] += answer["counts"][key]
            if commit:
                done.add(batch)
                done_file.write_text(json.dumps(sorted(done)))
    return total


def _blocked(ledger: Ledger, keys: list) -> bool:
    return any(ledger.db.execute("SELECT 1 FROM blocked WHERE kind=? AND value=?", k).fetchone() for k in keys if k)


