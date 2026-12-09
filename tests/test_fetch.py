"""fetch.py, against canned CourtListener responses (no network)."""

import json
from pathlib import Path
from typing import Any

import pytest

import fetch

RESPONSES: dict[str, dict[str, Any]] = {
    "opinions/725046": {
        "id": 725046,
        "cluster_id": 1,
        "type": "040dissent",
        "html_with_citations": "<p>text</p>",
    },
    "opinions/436234": {"id": 436234, "cluster_id": 2},
    "opinions/535689": {"id": 535689, "cluster_id": 2},
    "clusters/1": {
        "id": 1,
        "case_name": "",
        "case_name_short": "Garcia",
        "date_filed": "1996-08-26",
        "absolute_url": "/opinion/1/garcia/",
        "docket_id": 5,
        "citations": [
            {"volume": "1996", "reporter": "WL", "page": "479510", "type": 7},
            {"volume": "94", "reporter": "F.3d", "page": "57", "type": 1},
        ],
    },
    "clusters/2": {
        "id": 2,
        "case_name": "United States v. Torniero",
        "date_filed": "1984-05-24",
        "absolute_url": "/opinion/2/torniero/",
        "docket_id": 5,
        "citations": [],
    },
    "dockets/5": {"court_id": "ca2"},
    "courts/ca2": {"full_name": "Court of Appeals for the Second Circuit"},
}


@pytest.fixture
def canned(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    asked: list[str] = []

    def get(path: str, token: str) -> dict[str, Any]:
        asked.append(path)
        return RESPONSES[path.split("/?")[0]]

    monkeypatch.setattr(fetch, "get", get)
    monkeypatch.setenv("COURTLISTENER_API_TOKEN", "test-token")
    return asked


def test_fetch_writes_what_build_reads(
    project: Path, canned: list[str]
) -> None:
    for path in (project / "source").iterdir():
        path.unlink()
    assert fetch.main([], root=project) == 0
    source = project / "source"
    assert (source / "725046.html").read_text("utf-8") == "<p>text</p>"
    meta = json.loads((source / "725046.meta.json").read_text("utf-8"))
    assert meta == {
        "opinion_id": 725046,
        "cluster_id": 1,
        "case_name": "Garcia",
        "court": "Court of Appeals for the Second Circuit",
        "citation": "94 F.3d 57",
        "date_filed": "1996-08-26",
        "url": "https://www.courtlistener.com/opinion/1/garcia/",
        "opinion_type": "040dissent",
    }
    assert (
        json.loads((source / "cited_436234.meta.json").read_text("utf-8"))[
            "citation"
        ]
        == ""
    )
    assert sum(path.startswith("opinions/725046") for path in canned) == 1


def test_existing_sources_are_kept_unless_refreshed(
    project: Path, canned: list[str]
) -> None:
    before = (project / "source" / "725046.html").read_bytes()
    assert fetch.main([], root=project) == 0
    assert (project / "source" / "725046.html").read_bytes() == before
    assert not any(path.startswith("opinions/725046") for path in canned)
    assert fetch.main(["--refresh"], root=project) == 0
    assert (project / "source" / "725046.html").read_text(
        "utf-8"
    ) == "<p>text</p>"


def test_citation_order_follows_courtlistener() -> None:
    cites = [
        {"volume": "1", "reporter": "WL", "page": "2", "type": 7},
        {"volume": "3", "reporter": "S. Ct.", "page": "4", "type": 1},
        {"volume": "5", "reporter": "U.S.", "page": "6", "type": 1},
    ]
    assert fetch.best_citation(cites) == "5 U.S. 6"
    assert fetch.best_citation([]) == ""


def test_a_missing_token_and_api_errors_are_reported(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("COURTLISTENER_API_TOKEN", raising=False)
    assert fetch.main([], root=project) == 1
    assert "COURTLISTENER_API_TOKEN" in capsys.readouterr().err

    def fail(path: str, token: str) -> dict[str, Any]:
        raise fetch.FetchError("opinions/1/: HTTP 401")

    monkeypatch.setenv("COURTLISTENER_API_TOKEN", "bad")
    monkeypatch.setattr(fetch, "get", fail)
    assert fetch.main(["--refresh"], root=project) == 1
    assert "HTTP 401" in capsys.readouterr().err
