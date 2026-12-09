"""Download the sources for every case in packages.json from CourtListener.

For each citing opinion: source/<opinion_id>.html (its html_with_citations)
and source/<opinion_id>.meta.json. For each cited case:
source/cited_<cited_id>.meta.json. A meta file holds the case name, court,
citation, filing date and CourtListener link.

Files that already exist are left alone, because packages already sent
were built from them. --refresh downloads them again.

Usage: COURTLISTENER_API_TOKEN=... uv run fetch.py [--refresh]
(The token is on your CourtListener profile page, under "API".)
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from shared import CL, ROOT, CaseMeta, ConfigError, load_config

API = f"{CL}/api/rest/v4"
RETRY_STATUS = frozenset({429, 500, 502, 503, 504})
ATTEMPTS = 4

# Citation.type values in CourtListener, most preferred first, following
# its own sort_cites(): neutral, federal, early SCOTUS, specialty, regional,
# state, West, Lexis.
TYPE_RANK = {8: 0.0, 1: 1.0, 5: 2.0, 4: 3.0, 3: 4.0, 2: 5.0, 7: 6.0, 6: 7.0}


class FetchError(Exception):
    """CourtListener did not return what was asked for."""


def get(path: str, token: str) -> dict[str, Any]:
    """GET one API path, retrying when the server is busy."""
    request = urllib.request.Request(
        f"{API}/{path}",
        headers={
            "Authorization": f"Token {token}",
            "User-Agent": "flp-citator-annotator",
        },
    )
    for attempt in range(1, ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                data: dict[str, Any] = json.load(response)
                return data
        except urllib.error.HTTPError as err:
            if err.code in RETRY_STATUS and attempt < ATTEMPTS:
                time.sleep(2**attempt)
                continue
            hint = {
                401: " (is COURTLISTENER_API_TOKEN right?)",
                404: " (no such id)",
                429: " (rate limited: try again later)",
            }.get(err.code, "")
            raise FetchError(f"{path}: HTTP {err.code}{hint}") from None
        except urllib.error.URLError as err:
            raise FetchError(f"{path}: {err.reason}") from None
    raise FetchError(f"{path}: gave up after {ATTEMPTS} attempts")


def citation_rank(citation: dict[str, Any]) -> float:
    rank = TYPE_RANK.get(citation.get("type", 0), 8.0)
    if rank == 1.0:  # federal: U.S., then S. Ct., then L. Ed., then the rest
        reporter = str(citation.get("reporter", ""))
        if reporter == "U.S.":
            return 1.1
        if reporter == "S. Ct.":
            return 1.2
        return 1.3 if "L. Ed." in reporter else 1.4
    return rank


def best_citation(citations: list[dict[str, Any]]) -> str:
    if not citations:
        return ""
    best = min(citations, key=citation_rank)
    return " ".join(str(best[key]) for key in ("volume", "reporter", "page"))


def case_meta(opinion: dict[str, Any], token: str) -> CaseMeta:
    """The details of the case an opinion belongs to."""
    cluster = get(
        f"clusters/{opinion['cluster_id']}/?fields=id,case_name,"
        "case_name_full,case_name_short,date_filed,citations,absolute_url,"
        "docket_id",
        token,
    )
    docket = get(f"dockets/{cluster['docket_id']}/?fields=court_id", token)
    court = get(f"courts/{docket['court_id']}/?fields=full_name", token)
    name = (
        cluster.get("case_name")
        or cluster.get("case_name_short")
        or cluster.get("case_name_full")
        or f"Case {cluster['id']}"
    )
    return {
        "opinion_id": opinion["id"],
        "cluster_id": cluster["id"],
        "case_name": name,
        "court": court["full_name"],
        "citation": best_citation(cluster.get("citations") or []),
        "date_filed": cluster["date_filed"],
        "url": CL + cluster["absolute_url"],
    }


def write_json(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, indent=2) + "\n", "utf-8")


def fetch_citing(
    opinion_id: int, token: str, source: Path, refresh: bool
) -> None:
    html_path = source / f"{opinion_id}.html"
    meta_path = source / f"{opinion_id}.meta.json"
    if html_path.exists() and meta_path.exists() and not refresh:
        print(f"kept    {opinion_id} (citing opinion)")
        return
    opinion = get(
        f"opinions/{opinion_id}/?fields=id,cluster_id,type,"
        "html_with_citations",
        token,
    )
    text = opinion.get("html_with_citations") or ""
    if not text.strip():
        raise FetchError(f"opinion {opinion_id} has no html_with_citations")
    meta = case_meta(opinion, token)
    meta["opinion_type"] = opinion.get("type") or ""
    html_path.write_bytes(text.encode("utf-8"))
    write_json(meta_path, meta)
    print(f"fetched {opinion_id} (citing opinion): {meta['case_name']}")


def fetch_cited(
    cited_id: int, token: str, source: Path, refresh: bool
) -> None:
    meta_path = source / f"cited_{cited_id}.meta.json"
    if meta_path.exists() and not refresh:
        print(f"kept    {cited_id} (cited case)")
        return
    opinion = get(f"opinions/{cited_id}/?fields=id,cluster_id", token)
    meta = case_meta(opinion, token)
    write_json(meta_path, meta)
    print(f"fetched {cited_id} (cited case): {meta['case_name']}")


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    parser = argparse.ArgumentParser(
        description="Download the sources for every case in packages.json."
    )
    parser.add_argument(
        "--refresh",
        action="store_true",
        help="download again even when the files exist (this can change "
        "the opinion text that sent packages were built from)",
    )
    args = parser.parse_args(argv)
    token = os.environ.get("COURTLISTENER_API_TOKEN")
    if not token:
        print("error: set COURTLISTENER_API_TOKEN first", file=sys.stderr)
        return 1
    try:
        config = load_config(root / "packages.json")
        cases = [c for p in config["packages"] for c in p["cases"]]
        source = root / "source"
        source.mkdir(exist_ok=True)
        for opinion_id in sorted({c["opinion_id"] for c in cases}):
            fetch_citing(opinion_id, token, source, args.refresh)
        for cited_id in sorted({c["target_cited_id"] for c in cases}):
            fetch_cited(cited_id, token, source, args.refresh)
    except (FetchError, ConfigError) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
