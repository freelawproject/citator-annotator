"""Constants, data shapes and config loading shared by the three scripts."""

import json
import re
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict

ROOT = Path(__file__).parent
CL = "https://www.courtlistener.com"
# CourtListener's Opinion.type codes, as the annotation page words them.
OPINION_TYPES = {
    "010combined": "Combined opinion",
    "015unamimous": "Unanimous opinion",
    "020lead": "Lead opinion",
    "025plurality": "Plurality opinion",
    "030concurrence": "Concurrence",
    "035concurrenceinpart": "Concurrence in part",
    "040dissent": "Dissent",
    "050addendum": "Addendum",
    "060remittitur": "Remittitur",
    "070rehearing": "Rehearing",
    "080onthemerits": "On the merits",
    "090onmotiontostrike": "On motion to strike",
    "100trialcourt": "Trial court document",
}
# The part of a decision an opinion of each type is. A type not listed here
# (a combined opinion above all) can hold several parts in one text, so the
# annotator says which part each mention sits in.
OPINION_PARTS = {
    "015unamimous": "majority",
    "020lead": "majority",
    "025plurality": "majority",
    "030concurrence": "concurrence",
    "035concurrenceinpart": "concurrence",
    "040dissent": "dissent",
}

# The case-file format. Bump it here and in common.js (SCHEMA) together.
SCHEMA = "flp-citator-annotation/4"

PACKAGE_ID = re.compile(r"[a-z0-9][a-z0-9_-]*")
SEVERITIES = ("Stop", "Warning", "Caution", "Neutral")
GROUPS = ("Citing Reference", "Direct History")


class ConfigError(Exception):
    """packages.json or treatments.json is missing something or malformed."""


class CaseSpec(TypedDict):
    opinion_id: int
    target_cited_id: int


class PackageSpec(TypedDict):
    package_id: str
    cases: list[CaseSpec]


class Config(TypedDict):
    title: str
    packages: list[PackageSpec]


class Treatment(TypedDict):
    label: str
    group: Literal["Citing Reference", "Direct History"]
    severity: Literal["Stop", "Warning", "Caution", "Neutral"]
    recognizable: NotRequired[bool]


class CaseMeta(TypedDict):
    """One case's details, as fetch.py saves them in source/."""

    opinion_id: int
    cluster_id: int
    case_name: str
    court: str
    citation: str
    date_filed: str
    url: str
    opinion_type: NotRequired[str]


class Mention(TypedDict):
    mention_id: str
    index: int
    char_start: int
    char_end: int
    text: str


class Authority(TypedDict):
    cited_id: str
    case_name: str


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        raise ConfigError(f"{path.name} is missing") from None
    except ValueError as err:
        raise ConfigError(f"{path.name} is not valid JSON: {err}") from None


def _positive_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def load_config(path: Path) -> Config:
    """Read and check packages.json: the packages and the cases in each."""
    raw = read_json(path)
    name = path.name
    if not isinstance(raw, dict) or not isinstance(raw.get("title"), str):
        raise ConfigError(f'{name} needs a "title"')
    packages = raw.get("packages")
    if not isinstance(packages, list) or not packages:
        raise ConfigError(f'{name} needs a non-empty "packages" list')
    seen: set[str] = set()
    for package in packages:
        package_id = (
            package.get("package_id") if isinstance(package, dict) else None
        )
        if not isinstance(package_id, str) or not PACKAGE_ID.fullmatch(
            package_id
        ):
            raise ConfigError(
                f"{name}: package_id {package_id!r} must be lower-case "
                "letters, digits, - or _"
            )
        if package_id in seen:
            raise ConfigError(
                f"{name}: package_id {package_id!r} is used twice"
            )
        seen.add(package_id)
        cases = package.get("cases")
        if not isinstance(cases, list) or not cases:
            raise ConfigError(
                f'{name}: {package_id} needs a non-empty "cases" list'
            )
        pairs: set[tuple[int, int]] = set()
        for case in cases:
            if not (
                isinstance(case, dict)
                and _positive_int(case.get("opinion_id"))
                and _positive_int(case.get("target_cited_id"))
            ):
                raise ConfigError(
                    f"{name}: {package_id}: each case needs a whole-number "
                    '"opinion_id" and "target_cited_id"'
                )
            pair = (case["opinion_id"], case["target_cited_id"])
            if pair in pairs:
                raise ConfigError(
                    f"{name}: {package_id} lists case {pair} twice"
                )
            pairs.add(pair)
    return {"title": raw["title"], "packages": packages}


def load_treatments(path: Path) -> list[Treatment]:
    """Read and check treatments.json."""
    raw = read_json(path)
    if not isinstance(raw, list) or not raw:
        raise ConfigError(f"{path.name} must be a non-empty list")
    labels: set[str] = set()
    for item in raw:
        ok = (
            isinstance(item, dict)
            and isinstance(item.get("label"), str)
            and item.get("group") in GROUPS
            and item.get("severity") in SEVERITIES
            and isinstance(item.get("recognizable", True), bool)
        )
        if not ok:
            raise ConfigError(f"{path.name}: bad treatment {item!r}")
        if item["label"] in labels:
            raise ConfigError(
                f"{path.name}: {item['label']!r} is listed twice"
            )
        labels.add(item["label"])
    return raw


def is_done(record: dict[str, Any]) -> bool:
    """A mention is done once it has a treatment or has been retagged.

    The same rule as isDone() in app.js.
    """
    return bool(record.get("treatments")) or (
        record.get("resolution", "as_tagged") != "as_tagged"
    )
