"""treatments.json, frozen here so a change to it is deliberate. It is the
Treatments table in ai-research with the five combined Direct History
labels broken into their parts: "Reversed and remanded by" is "Reversed by"
plus "Remanded by", and "Affirmed in part; Reversed in part by" is "Affirmed
in part by" plus "Reversed in part by". Annotators pick each part."""

from pathlib import Path

from shared import load_treatments

PROJECT = Path(__file__).parent.parent
EXPECTED = {
    "Citing Reference": {
        "Stop": {"Overruled by", "Abrogated by"},
        "Warning": {"Questioned by", "Disapproved by", "Limited by"},
        "Caution": {
            "Criticized by",
            "Distinguished by",
            "Declined to follow by",
        },
        "Neutral": {"Cited by"},
    },
    "Direct History": {
        "Stop": {"Reversed by", "Vacated by"},
        "Warning": {"Reversed in part by", "Vacated in part by"},
        "Caution": {"Modified by", "Remanded by", "Cert. granted by"},
        "Neutral": {
            "Dismissed by",
            "Cert. denied by",
            "Affirmed by",
            "Affirmed in part by",
        },
    },
}


def test_treatments_match_the_expected_list() -> None:
    treatments = load_treatments(PROJECT / "treatments.json")
    found: dict[str, dict[str, set[str]]] = {}
    for t in treatments:
        found.setdefault(t["group"], {}).setdefault(t["severity"], set()).add(
            t["label"]
        )
    assert found == EXPECTED
    assert len(treatments) == 20


def test_only_cited_by_cannot_be_recognized() -> None:
    treatments = load_treatments(PROJECT / "treatments.json")
    assert [
        t["label"] for t in treatments if t.get("recognizable") is False
    ] == ["Cited by"]
