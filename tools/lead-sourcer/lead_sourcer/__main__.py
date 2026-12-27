"""Command line. Run `python -m lead_sourcer --help`."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

import pyarrow.compute as pc

from . import apex as apex_api
from .clean import GRADES
from .ledger import Ledger, contact_key, keys_from_csv
from .overture import Places, cache_root
from .regions import RegionError, parse, search
from .sourcer import IndustryError, Options, industries, industry_keys, run


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="lead_sourcer", description="Free, bulk US business leads for Apex.")
    parser.add_argument("--home", type=Path, default=cache_root(),
                        help="where the download cache and the record of past runs live (default ~/.lead-sourcer)")
    commands = parser.add_subparsers(dest="command", required=True)

    pull = commands.add_parser("pull", help="find leads for one or more regions and industries")
    pull.add_argument("--region", action="append", required=True,
                      help='us, state:TN, "metro:Memphis", "county:Shelby, TN", "city:Memphis, TN", '
                           '"near:Memphis, TN, 25mi", zip:38103. Repeat for more; each gets its own folder.')
    pull.add_argument("--industry", required=True, help="one or more, separated by commas, or all")
    pull.add_argument("--out", type=Path, default=Path("leads"), help="folder for the results (default ./leads)")
    pull.add_argument("--grade", default="AB", help="grades to keep (default AB)")
    pull.add_argument("--limit", type=_positive, help="stop at this many leads per region, best first")
    pull.add_argument("--need-email", action="store_true", help="only leads with an email")
    pull.add_argument("--need-website", action="store_true", help="only leads with their own website")
    pull.add_argument("--keep-chains", action="store_true", help="keep franchises and national brands")
    pull.add_argument("--exclude", type=Path, action="append", default=[], help="CSV of businesses to leave out")
    pull.add_argument("--again", action="store_true", help="include leads that an earlier run handed over")
    pull.add_argument("--release", help="an Overture release, like 2026-12-16.0 (default: newest)")

    sync = commands.add_parser("download", help="download a region now, so later pulls work offline")
    sync.add_argument("--region", action="append", required=True)

    find = commands.add_parser("regions", help="look up a metro or county name")
    find.add_argument("words", nargs="+")
    commands.add_parser("industries", help="list the industries you can ask for")
    cats = commands.add_parser("categories", help="count listing categories in a region, to add an industry")
    cats.add_argument("word")
    cats.add_argument("--region", default="metro:Memphis")

    block = commands.add_parser("block", help="never hand these over again: phones, emails, websites or a CSV")
    block.add_argument("items", nargs="+")
    block.add_argument("--reason", default="asked not to be contacted")

    commands.add_parser("runs", help="list past runs")
    forget = commands.add_parser("forget", help="let a past run's leads be handed over again")
    forget.add_argument("run")
    commands.add_parser("clean-cache", help="delete downloads of older releases")
    commands.add_parser("refresh-chains", help="rebuild the list of chain websites (downloads the whole US)")

    commands.add_parser("apex-sync", help="learn which leads and opt-outs Apex already has")
    send = commands.add_parser("apex-import", help="send a finished run to Apex; a preview unless --commit is given")
    send.add_argument("folder", type=Path)
    send.add_argument("--commit", action="store_true", help="write the leads into Apex")

    # A Windows console may lack a letter that a town or business name has.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    args = parser.parse_args(argv)
    args.home.mkdir(parents=True, exist_ok=True)
    try:
        return COMMANDS[args.command](args)
    except (RegionError, IndustryError, apex_api.ApexError, ValueError, RuntimeError, OSError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Stopped. Run the same command again to carry on where it left off.", file=sys.stderr)
        return 130


def _positive(text: str) -> int:
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return value


def _ledger(args: argparse.Namespace) -> Ledger:
    return Ledger(args.home / "ledger.sqlite")


def _log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def _pull(args: argparse.Namespace) -> int:
    grades = "".join(sorted(set(args.grade.upper())))
    if not grades or set(grades) - set(GRADES):
        raise ValueError(f"--grade takes letters from {GRADES}, like AB")
    keys = list(industries()) if args.industry.strip().lower() == "all" else industry_keys(args.industry)
    options = Options(grades, args.limit, args.need_email, args.need_website, args.keep_chains, args.again)
    excluded = {key for path in args.exclude for key in keys_from_csv(path)}
    places = Places(args.release, args.home, log=_log)
    # Read every region first, so a typo in the last one does not waste the others.
    regions = []
    for spec in args.region:
        started, before = time.monotonic(), places.downloaded_groups
        region = parse(spec, places)
        regions.append((region, (time.monotonic() - started, places.downloaded_groups - before)))
    with _ledger(args) as ledger:
        for region, lookup in regions:
            _report(run(places, region, keys, options, ledger, args.out, excluded, lookup))
    return 0


def _report(result) -> None:
    s = result.summary
    print(f"\n{s['region']}: {s['leads']:,} leads from {s['listings']:,} listings in {s['seconds']} seconds")
    if s["leads"]:
        grades = ", ".join(f"{g} {n:,}" for g, n in s["by_grade"].items())
        print(f"  Grades: {grades}")
        print(f"  Phone {s['with_phone']:,}, website {s['with_website']:,}, email {s['with_email']:,}")
    for reason, n in s["dropped"].items():
        print(f"  Left out {n:,}: {reason}")
    print(f"  Saved to {result.folder}" if result.folder else "  Nothing new to save")


def _download(args: argparse.Namespace) -> int:
    places = Places(home=args.home, log=_log)
    for spec in args.region:
        paths = places.sync(parse(spec, places).boxes)
        print(f"{spec}: ready, {len(paths)} map sections, {places.downloaded_groups} downloaded now")
    return 0


def _regions(args: argparse.Namespace) -> int:
    hits = search(" ".join(args.words))
    print("\n".join(hits[:60]) or "Nothing matches.")
    if len(hits) > 60:
        print(f"... and {len(hits) - 60} more")
    return 0 if hits else 1


def _industries(_args: argparse.Namespace) -> int:
    for key, spec in industries().items():
        print(f"{key:20} {spec['apex']:20} {', '.join(spec['categories'])}")
    return 0


def _categories(args: argparse.Namespace) -> int:
    places = Places(home=args.home, log=_log)
    table = places.read(parse(args.region, places).boxes)
    used = {c for spec in industries().values() for c in spec["categories"]}
    counts = sorted(((r["counts"], r["values"]) for r in pc.value_counts(table["category"]).to_pylist()
                     if r["values"] and args.word.lower() in r["values"]), reverse=True)
    for n, name in counts:
        print(f"{n:8,} {name}{'  (already in an industry)' if name in used else ''}")
    return 0 if counts else 1


def _block(args: argparse.Namespace) -> int:
    keys = []
    for item in args.items:
        found = keys_from_csv(Path(item)) if item.lower().endswith(".csv") else [contact_key(item)]
        if not found or found == [None]:
            raise ValueError(f'"{item}" is not a phone, email, website or CSV file. Nothing was blocked.')
        keys += found
    with _ledger(args) as ledger:
        added = ledger.block(keys, args.reason)
        print(f"Blocked {added} new. The do-not-contact list now has {ledger.blocked_count()}.")
    return 0


def _runs(args: argparse.Namespace) -> int:
    with _ledger(args) as ledger:
        for name, leads, at in ledger.runs():
            print(f"{at}  {leads:7,}  {name}")
    return 0


def _forget(args: argparse.Namespace) -> int:
    with _ledger(args) as ledger:
        if not ledger.forget(args.run):
            raise ValueError(f'No run named "{args.run}". Use "runs" to list them.')
    print(f"{args.run} forgotten. Its files are untouched, and its leads can come up again.")
    return 0


def _clean_cache(args: argparse.Namespace) -> int:
    folders = sorted(p for p in (args.home / "cache").glob("*/*") if p.is_dir())
    for old in folders[:-1]:
        shutil.rmtree(old)
        print(f"Deleted {old}")
    return 0


def _refresh_chains(args: argparse.Namespace) -> int:
    from .chains import refresh
    print(f"{refresh(Places(home=args.home, log=_log)):,} chain websites saved")
    return 0


def _apex_sync(args: argparse.Namespace) -> int:
    with _ledger(args) as ledger:
        apex_api.sync(apex_api.Apex(), ledger, args.home)
    return 0


def _apex_import(args: argparse.Namespace) -> int:
    with _ledger(args) as ledger:
        total = apex_api.send(apex_api.Apex(), ledger, args.folder, args.commit)
    print(json.dumps(total))
    print("Written to Apex." if args.commit else "Preview only, nothing was written. Add --commit to import.")
    return 0


COMMANDS = {
    "pull": _pull, "download": _download, "regions": _regions, "industries": _industries, "categories": _categories,
    "block": _block, "runs": _runs, "forget": _forget, "clean-cache": _clean_cache,
    "refresh-chains": _refresh_chains, "apex-sync": _apex_sync, "apex-import": _apex_import,
}

if __name__ == "__main__":
    sys.exit(main())
