"""summarize.py: progress per returned folder and the merged CSV."""

import csv
import json
import shutil
from pathlib import Path
from typing import Any

import pytest

import summarize


def answer(
    folder: Path, name: str, annotator: str, records: list[dict[str, Any]]
) -> None:
    path = folder / name
    case = json.loads(path.read_text("utf-8"))
    case["annotator"] = annotator
    case["saved_at"] = "2026-01-02T00:00:00Z"
    case["records"] = records
    path.write_text(json.dumps(case), "utf-8")


def record(mention: str, **fields: Any) -> dict[str, Any]:
    return {
        "case_id": "725046-436234",
        "mention_id": mention,
        "resolution": "as_tagged",
        "treatments": [],
        "note": "",
        "updated_at": "2026-01-02T00:00:00Z",
        **fields,
    }


def returned(package: Path, tmp_path: Path, who: str) -> Path:
    folder = tmp_path / "returned" / who / "test-pack"
    shutil.copytree(package, folder)
    return folder


def run(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> tuple[str, list[dict[str, str]]]:
    out = tmp_path / "summary.csv"
    assert summarize.main([str(tmp_path / "returned"), "--out", str(out)]) == 0
    with out.open(encoding="utf-8", newline="") as handle:
        return capsys.readouterr().out, list(csv.DictReader(handle))


def test_one_line_per_folder_even_when_some_files_have_no_name(
    package: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = returned(package, tmp_path, "ana")
    answer(
        folder,
        "725046-436234.json",
        "Ana",
        [
            record(
                "m1",
                treatments=[
                    {"label": "Distinguished by", "class": "applied"},
                    {"label": "Overruled by", "class": "recognized"},
                ],
            ),
            record("m2", resolution="not_a_citation"),
            record("m3", note="=SUM(A1)", updated_at=None),
        ],
    )
    (folder / "notes.json").write_text('{"not": "a case file"}', "utf-8")
    printed, rows = run(tmp_path, capsys)
    lines = [line for line in printed.splitlines() if "mentions done" in line]
    assert len(lines) == 1 and lines[0].startswith("Ana / test-pack: 2 of 11")
    assert "skipped 1 files" in printed
    first = rows[0]
    assert first["annotator"] == "Ana" and first["folder"] == "ana/test-pack"
    assert first["applied_treatments"] == "Distinguished by"
    assert first["recognized_treatments"] == "Overruled by"
    assert rows[2]["note"] == "'=SUM(A1)"


def test_two_people_with_the_same_name_stay_apart(
    package: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for who in ("alice-1", "alice-2"):
        folder = returned(package, tmp_path, who)
        answer(
            folder,
            "725046-436234.json",
            "Alice",
            [
                record(
                    "m1",
                    treatments=[{"label": "Cited by", "class": "applied"}],
                )
            ],
        )
    printed, rows = run(tmp_path, capsys)
    lines = [line for line in printed.splitlines() if "mentions done" in line]
    assert len(lines) == 2 and all("1 of 11" in line for line in lines)
    assert "2 folders hold test-pack under the name 'Alice'" in printed
    assert {row["folder"] for row in rows} == {
        "alice-1/test-pack",
        "alice-2/test-pack",
    }


def test_a_case_saved_twice_counts_once_newest_first(
    package: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = returned(package, tmp_path, "ana")
    cited = [{"label": "Cited by", "class": "applied"}]
    answer(
        folder, "725046-436234.json", "Ana", [record("m1", treatments=cited)]
    )
    copy = folder / "725046-436234 (1).json"
    shutil.copy(folder / "725046-436234.json", copy)
    newer = json.loads(copy.read_text("utf-8"))
    newer["saved_at"] = "2026-01-03T00:00:00Z"
    newer["records"].append(record("m2", treatments=cited))
    copy.write_text(json.dumps(newer), "utf-8")
    printed, rows = run(tmp_path, capsys)
    assert "Ana / test-pack: 2 of 11 mentions done" in printed
    assert "ignored 1 older copies" in printed
    assert [row["mention_id"] for row in rows] == ["m1", "m2"]


def test_a_blank_package_counts_as_nothing_done(
    package: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    returned(package, tmp_path, "nobody")
    printed, rows = run(tmp_path, capsys)
    assert "(no name) / test-pack: 0 of 11 mentions done" in printed
    assert rows == []


def test_bad_paths_and_empty_folders_fail(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert summarize.main([str(tmp_path / "missing")]) == 1
    assert "not found" in capsys.readouterr().err
    (tmp_path / "empty").mkdir()
    assert summarize.main([str(tmp_path / "empty")]) == 1
    assert "no case files" in capsys.readouterr().err
