"""Report progress and merge returned packages into one flat CSV.

Give it the folders annotators sent back, each annotator's in its own
folder (unzip a returned zip first). One returned folder is one
annotator's copy of one package: its name is taken from whichever of its
files carry one, since a case that was never opened has none.

Prints mentions done of total for each returned folder, and writes one CSV
row per mention. Treatments this court applied and treatments it reports
from another court go in separate columns, each joined with "; ".

Usage: uv run summarize.py returned/ --out summary.csv
"""

import argparse
import csv
import json
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from shared import SCHEMA, is_done

COLUMNS = [
    "package_id", "annotator", "folder", "file", "saved_at", "case_id",
    "citing_opinion_id", "citing_cluster_id", "mention_id", "mention_index",
    "mention_text", "char_start", "char_end", "tagged_cited_id",
    "resolution", "resolved_cited_id", "corrected_text", "opinion_part",
    "applied_treatments", "recognized_treatments", "note", "updated_at",
    "html_sha256",
]  # fmt: skip
FORMULA_START = ("=", "+", "-", "@")


@dataclass
class Returned:
    """One annotator's copy of one package: the case files of a folder."""

    folder: str
    package_id: str
    annotator: str = ""
    total: int = 0
    done: int = 0
    rows: list[dict[str, Any]] = field(default_factory=list)


def case_files(paths: list[Path]) -> list[tuple[str, Path]]:
    """Every candidate file, with a label for the folder it is in: its path
    below the folder given, which tells two returns of one package apart
    (alice/package-1, ben/package-1)."""
    found: list[tuple[str, Path]] = []
    for root in paths:
        if not root.is_dir():
            found.append((root.parent.name, root))
            continue
        for path in sorted(root.rglob("*.json")):
            below = path.parent.relative_to(root).as_posix()
            found.append((root.name if below == "." else below, path))
    return found


def load_case(path: Path) -> dict[str, Any] | None:
    """A case file's contents, or None if the file is not one."""
    try:
        payload = json.loads(path.read_text("utf-8"))
        ok = (
            payload["schema"] == SCHEMA
            and isinstance(payload["package_id"], str)
            and isinstance(payload["case"]["mentions"], list)
            and isinstance(payload["records"], list)
        )
    except (ValueError, KeyError, TypeError, UnicodeDecodeError):
        return None
    return payload if ok else None


def safe_cell(value: object) -> object:
    """Stop a spreadsheet from running a note that starts like a formula."""
    if isinstance(value, str) and value.startswith(FORMULA_START):
        return "'" + value
    return value


def rows_of(
    payload: dict[str, Any], path: Path, folder: str
) -> list[dict[str, Any]]:
    rows = []
    for record in payload["records"]:
        row = dict(record)
        row["package_id"] = payload["package_id"]
        row["saved_at"] = payload.get("saved_at")
        row["folder"] = folder
        row["file"] = path.name
        treatments = record.get("treatments") or []
        for kind in ("applied", "recognized"):
            row[f"{kind}_treatments"] = "; ".join(
                t["label"] for t in treatments if t.get("class") == kind
            )
        rows.append(row)
    return rows


def collect(
    paths: list[Path],
) -> tuple[list[Returned], list[Path], list[Path]]:
    """Group the case files by folder and package. Also lists the files
    skipped, and the older copies of a case saved twice in one folder (the
    newest save counts, the rule the site itself applies)."""
    newest: dict[tuple[Path, str, str], tuple[str, dict[str, Any], Path]] = {}
    labels: dict[Path, str] = {}
    skipped: list[Path] = []
    older: list[Path] = []
    for label, path in case_files(paths):
        payload = load_case(path)
        if payload is None:
            skipped.append(path)
            continue
        labels[path.parent] = label
        key = (path.parent, payload["package_id"], payload["case"]["case_id"])
        saved_at = payload.get("saved_at") or ""
        if key in newest and newest[key][0] >= saved_at:
            older.append(path)
            continue
        if key in newest:
            older.append(newest[key][2])
        newest[key] = (saved_at, payload, path)

    groups: dict[tuple[Path, str], Returned] = {}
    for (folder, package_id, _), (_, payload, path) in newest.items():
        group = groups.setdefault(
            (folder, package_id), Returned(labels[folder], package_id)
        )
        group.annotator = group.annotator or payload.get("annotator") or ""
        group.total += len(payload["case"]["mentions"])
        group.done += sum(1 for r in payload["records"] if is_done(r))
        group.rows += rows_of(payload, path, labels[folder])
    return list(groups.values()), skipped, older


def write_csv(groups: list[Returned], out: Path) -> int:
    count = 0
    with out.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=COLUMNS)
        writer.writeheader()
        for group in groups:
            for row in group.rows:
                row["annotator"] = group.annotator
                writer.writerow(
                    {column: safe_cell(row.get(column)) for column in COLUMNS}
                )
                count += 1
    return count


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Report progress and merge returned packages into a CSV."
    )
    parser.add_argument(
        "paths", nargs="+", type=Path, help="returned folders (or files)"
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("summary.csv"),
        help="CSV to write (default: summary.csv)",
    )
    args = parser.parse_args(argv)
    missing = [str(p) for p in args.paths if not p.exists()]
    if missing:
        print(f"error: not found: {', '.join(missing)}", file=sys.stderr)
        return 1

    groups, skipped, older = collect(args.paths)
    if not groups:
        print("error: no case files found", file=sys.stderr)
        return 1
    groups.sort(key=lambda g: (g.package_id, g.annotator.lower(), g.folder))
    same: defaultdict[tuple[str, str], int] = defaultdict(int)
    for group in groups:
        same[group.annotator, group.package_id] += 1
        name = group.annotator or "(no name)"
        print(
            f"{name} / {group.package_id}: {group.done} of {group.total} "
            f"mentions done  [{group.folder}]"
        )
    for (annotator, package_id), times in same.items():
        if times > 1 and annotator:
            print(
                f"note: {times} folders hold {package_id} under the name "
                f"{annotator!r}: two people, or the same return twice?"
            )
    if older:
        print(
            f"ignored {len(older)} older copies of a case saved twice: "
            + ", ".join(str(path) for path in older)
        )
    if skipped:
        print(f"skipped {len(skipped)} files that are not case files")
    count = write_csv(groups, args.out)
    print(f"wrote {count} rows to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
