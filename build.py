"""Build the Citator annotator site and the packages.

The site (dist/) is the same for every annotator and holds no cases:
index.html, compare.html, codebook.html and fonts/. Host it on any static host.

A package (packages/<package_id>/) is one annotator's work: one blank file
per case, named <citing opinion id>-<cited id>.json. Packages are built only
when packages.json exists, from the sources fetch.py saved in source/.

A package folder that already exists is never rewritten, so rebuilding the
site cannot wipe answers saved in it. To write named packages again:

    uv run build.py --packages package-1 package-2

Even then, a package that holds answers is skipped unless --force is given.

Usage: uv run build.py [--site-only] [--packages ID ...] [--force]
"""

import argparse
import base64
import hashlib
import html
import json
import re
import shutil
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from shared import (
    OPINION_PARTS,
    OPINION_TYPES,
    ROOT,
    SCHEMA,
    SEVERITIES,
    Authority,
    CaseMeta,
    CaseSpec,
    Config,
    ConfigError,
    Mention,
    PackageSpec,
    Treatment,
    load_config,
    load_treatments,
    read_json,
)


def words(text: str) -> list[str]:
    return text.split()


# What survives of an opinion's HTML. common.js gets the same lists (they
# are injected at build time), so the page and the build cannot disagree.
ALLOWED_TAGS = words(
    "opinion author p em i b strong u span a blockquote div sup sub br hr "
    "h1 h2 h3 h4 h5 h6 pre table thead tbody tr td th ul ol li center"
)
# Removed together with everything inside them.
REMOVED_TAGS = words(
    "script style iframe object embed link meta base form input button "
    "textarea select svg math img video audio"
)
ALLOWED_ATTRS = ["id", "class", "data-id", "label", "citation-index", "type"]
ALLOWED_CLASSES = [
    "citation",
    "no-link",
    "multiple-matches",
    "star-pagination",
    "footnote",
    "footnotes",
]
VOID_TAGS = frozenset(
    words(
        "area base br col embed hr img input link meta param source track wbr"
    )
)
# Tags that separate words in the plain text the mention offsets index
# into. Deliberately independent of ALLOWED_TAGS: unwrapping a tag must not
# glue the words on either side of it together.
SEPARATOR_TAGS = frozenset(
    words(
        "opinion author p blockquote div br hr h1 h2 h3 h4 h5 h6 pre table "
        "tr td th li ul ol center dd dt dl section article aside caption "
        "footnote header footer"
    )
)
WHITESPACE = re.compile(r"\s+")
NAME_PREFIX = "Citation for case: "

SEVERITY_MEANING = {
    "Stop": "The cited case, or the part treated, is no longer good law.",
    "Warning": "The cited case's authority is seriously weakened, or part "
    "of it is undone.",
    "Caution": "The cited case has been treated negatively but still stands.",
    "Neutral": "No negative treatment.",
}


class BuildError(Exception):
    """A source file or a package cannot be built; the message says why."""


@dataclass
class _Open:
    """An element the parser has opened and not yet closed."""

    tag: str
    cited_id: str | None = None
    mention: int | None = None  # index into OpinionParser.spans


class OpinionParser(HTMLParser):
    """Re-emit CourtListener html_with_citations through the allowlists,
    giving each citation span that resolves to the target case a
    data-mention-id (m1, m2, ... in document order).

    Citation links are unwrapped: the annotator shows citations as plain
    text. Only in-page links (footnotes) are kept.
    """

    def __init__(self, target_cited_id: str) -> None:
        super().__init__(convert_charrefs=True)
        self.target = target_cited_id
        self.out: list[str] = []
        self.plain: list[str] = []
        self.plain_len = 0
        self.dropping = 0
        self.open: list[_Open] = []
        self.spans: list[list[int]] = []  # [start, end] per mention
        self.authorities: dict[str, str] = {}

    def _add_plain(self, text: str) -> None:
        """Extend the plain text (whitespace collapsed) that char_start
        and char_end index into."""
        text = WHITESPACE.sub(" ", text)
        if not text:
            return
        if text[0] == " " and (not self.plain or self.plain[-1][-1] == " "):
            text = text[1:]
        if text:
            self.plain.append(text)
            self.plain_len += len(text)

    def _cited_now(self) -> str | None:
        """The cited id of the innermost open citation span, if any."""
        for entry in reversed(self.open):
            if entry.cited_id:
                return entry.cited_id
        return None

    def _kept_attrs(self, tag: str, given: dict[str, str]) -> dict[str, str]:
        kept = {k: v for k, v in given.items() if k in ALLOWED_ATTRS and v}
        if "class" in kept:
            classes = [
                c for c in kept["class"].split() if c in ALLOWED_CLASSES
            ]
            kept["class"] = " ".join(classes)
            if not classes:
                del kept["class"]
        if tag == "a":
            kept["href"] = given["href"]
        return kept

    def handle_starttag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        if tag in REMOVED_TAGS:
            if tag not in VOID_TAGS:
                self.dropping += 1
            return
        if self.dropping:
            return
        if tag in SEPARATOR_TAGS:
            self._add_plain(" ")
        # HTML keeps the first of a repeated attribute.
        given = {name: value or "" for name, value in reversed(attrs)}
        if tag == "a":
            name = given.get("aria-description", "")
            cited = self._cited_now()
            if cited and name.startswith(NAME_PREFIX):
                self.authorities[cited] = name.removeprefix(NAME_PREFIX)
            if not given.get("href", "").startswith("#"):
                return  # a citation link: keep its text, not the link
        elif tag not in ALLOWED_TAGS:
            return
        kept = self._kept_attrs(tag, given)
        entry = _Open(tag)
        if tag == "span" and "citation" in given.get("class", "").split():
            entry.cited_id = given.get("data-id") or None
        if entry.cited_id:
            self.authorities.setdefault(
                entry.cited_id, f"Case {entry.cited_id}"
            )
            if entry.cited_id == self.target:
                entry.mention = len(self.spans)
                self.spans.append([self.plain_len, self.plain_len])
                kept["data-mention-id"] = f"m{len(self.spans)}"
        rendered = "".join(
            f' {k}="{html.escape(v, quote=True)}"' for k, v in kept.items()
        )
        self.out.append(f"<{tag}{rendered}>")
        if tag not in VOID_TAGS:
            self.open.append(entry)

    def _close(self, entry: _Open) -> None:
        if entry.mention is not None:
            self.spans[entry.mention][1] = self.plain_len
        self.out.append(f"</{entry.tag}>")

    def handle_endtag(self, tag: str) -> None:
        if tag in REMOVED_TAGS:
            if tag not in VOID_TAGS and self.dropping:
                self.dropping -= 1
            return
        if self.dropping:
            return
        # Close the nearest open element of this tag, and with it anything
        # left open inside it. An end tag with nothing to close is ignored.
        for at in range(len(self.open) - 1, -1, -1):
            if self.open[at].tag == tag:
                while len(self.open) > at:
                    self._close(self.open.pop())
                break
        if tag in SEPARATOR_TAGS:
            self._add_plain(" ")

    def handle_data(self, data: str) -> None:
        if self.dropping:
            return
        self.out.append(html.escape(data, quote=False))
        self._add_plain(data)

    def finish(self) -> tuple[str, str, list[Mention]]:
        """Close what is still open; return (body, plain text, mentions)."""
        while self.open:
            self._close(self.open.pop())
        plain = "".join(self.plain)
        mentions: list[Mention] = []
        for number, (start, end) in enumerate(self.spans, start=1):
            text = plain[start:end]
            start += len(text) - len(text.lstrip())
            end = start + len(text.strip())
            if start == end:
                raise BuildError(f"mention m{number} has no text")
            mentions.append(
                {
                    "mention_id": f"m{number}",
                    "index": number,
                    "char_start": start,
                    "char_end": end,
                    "text": plain[start:end],
                }
            )
        return "".join(self.out).strip(), plain, mentions


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_case(spec: CaseSpec, source: Path) -> dict[str, Any]:
    """One case: the cleaned opinion, its mentions of the cited case, and
    both cases' details."""
    opinion_id = spec["opinion_id"]
    target_id = str(spec["target_cited_id"])
    name = f"{opinion_id}-{target_id}"
    try:
        raw = (source / f"{opinion_id}.html").read_bytes()
        meta: CaseMeta = read_json(source / f"{opinion_id}.meta.json")
    except (FileNotFoundError, ConfigError):
        raise BuildError(
            f"case {name}: source/{opinion_id}.html or its .meta.json is "
            "missing. Run fetch.py first."
        ) from None

    parser = OpinionParser(target_id)
    parser.feed(raw.decode("utf-8"))
    parser.close()
    try:
        body, plain, mentions = parser.finish()
    except BuildError as err:
        raise BuildError(f"case {name}: {err}") from None
    if not mentions:
        raise BuildError(
            f"case {name}: the opinion has no mention of cited id {target_id}"
        )

    # Cited-case details for the side panel: fetch.py's file when present,
    # else the name the citation link carries.
    target: dict[str, str] = {
        "cited_id": target_id,
        "case_name": parser.authorities[target_id],
        "url": "",
    }
    cited_meta = source / f"cited_{target_id}.meta.json"
    if cited_meta.exists():
        fetched = read_json(cited_meta)
        for key in ("case_name", "court", "citation", "date_filed", "url"):
            if fetched.get(key):
                target[key] = fetched[key]
    authorities: list[Authority] = [
        {"cited_id": cited_id, "case_name": case_name}
        for cited_id, case_name in sorted(
            parser.authorities.items(), key=lambda item: item[1].lower()
        )
    ]
    return {
        "case_id": name,
        "citing": {
            **meta,
            "opinion_type": OPINION_TYPES.get(
                meta.get("opinion_type", ""), ""
            ),
            "opinion_part": OPINION_PARTS.get(meta.get("opinion_type", "")),
        },
        "target": target,
        "source_sha256": hashlib.sha256(raw).hexdigest(),
        "html_sha256": sha256(body),
        "plain_sha256": sha256(plain),
        "html": body,
        "mentions": mentions,
        "authorities": authorities,
    }


# ---------------------------------------------------------------- the site


class ScriptCollector(HTMLParser):
    """Collects the text of each <script> element of a page."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.scripts: list[str] = []
        self.inside = False

    def handle_starttag(
        self, tag: str, attrs: list[tuple[str, str | None]]
    ) -> None:
        if tag == "script":
            self.inside = True
            self.scripts.append("")

    def handle_endtag(self, tag: str) -> None:
        if tag == "script":
            self.inside = False

    def handle_data(self, data: str) -> None:
        if self.inside:
            self.scripts[-1] += data


def inline_scripts(page: str) -> list[str]:
    """The page's inline scripts, exactly as the browser will hash them."""
    collector = ScriptCollector()
    collector.feed(page)
    collector.close()
    return collector.scripts


def with_csp(page: str) -> str:
    """Fill in the page's Content-Security-Policy: only its own inline
    script may run, and nothing may be loaded from or sent to another site.
    """
    hashes = [
        "'sha256-"
        + base64.b64encode(
            hashlib.sha256(script.encode("utf-8")).digest()
        ).decode("ascii")
        + "'"
        for script in inline_scripts(page)
    ]
    policy = "; ".join(
        [
            "default-src 'none'",
            "script-src " + (" ".join(hashes) or "'none'"),
            "style-src 'unsafe-inline'",
            "font-src 'self'",
            "img-src 'self' data:",
            "connect-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ]
    )
    return page.replace("__CSP__", policy)


def finish_page(page: str, style: str, name: str) -> str:
    page = with_csp(page.replace("__STYLE__", style))
    left = sorted(set(re.findall(r"__[A-Z][A-Za-z_ ]*__", page)))
    if left:
        raise BuildError(f"{name}: unfilled placeholders {left}")
    return page


def slug(label: str) -> str:
    return "t-" + re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")


def rich(text: str) -> str:
    """Escape code book text; *asterisks* mark a case name in italics."""
    return re.sub(r"\*(.+?)\*", r"<em>\1</em>", html.escape(text, quote=False))


def example(
    kind: str, label: str, entry: dict[str, str], labels: list[str]
) -> str:
    """One example box: kind "is" (the treatment) or "not" (a near miss)."""
    why = rich(entry["why"])
    if kind == "not":
        base = entry["instead"].split(" · ")[0]
        if base not in labels:
            raise BuildError(
                f"codebook.json: {label}: unknown 'instead' {base!r}"
            )
        why += (
            f' Use <a href="#{slug(base)}">'
            f"{html.escape(entry['instead'])}</a> instead."
        )
    head = "✓ This is" if kind == "is" else "✗ This is not"
    return (
        f'<div class="cb-ex cb-{"yes" if kind == "is" else "no"}">'
        f'<div class="cb-ex-head">{head} “{html.escape(label)}”</div>'
        f'<p class="cb-quote">“{rich(entry["text"])}”</p>'
        f'<p class="cb-why">{why}</p></div>'
    )


def treatment_card(
    treatment: Treatment, entry: dict[str, Any], labels: list[str]
) -> str:
    label, sev = treatment["label"], treatment["severity"]
    safe = html.escape(label)
    # Direct History treatments carry a definition only: their group's
    # introduction explains how to pick them.
    examples = (
        '<div class="cb-pair">'
        f"{example('is', label, entry['is'], labels)}"
        f"{example('not', label, entry['not'], labels)}</div>"
        if "is" in entry
        else ""
    )
    return (
        f'<article class="cb-card" id="{slug(label)}">'
        f'<header><span class="chip sev-{sev}">'
        f'<span class="dot dot-{sev}"></span>'
        f'<span class="chip-label">{safe}</span></span>'
        f'<span class="cb-tier">{html.escape(treatment["group"])} · {sev}'
        f'</span></header><p class="cb-def">{rich(entry["definition"])}</p>'
        f"{examples}</article>"
    )


def codebook_page(root: Path, treatments: list[Treatment], style: str) -> str:
    """The code book: prose from codebook_template.html plus one card per
    treatment from codebook.json. The two treatment lists must match, so
    the code book cannot drift from what annotators can pick."""
    entries: dict[str, Any] = read_json(root / "codebook.json")
    labels = [t["label"] for t in treatments]
    if set(labels) != set(entries):
        raise BuildError(
            "codebook.json and treatments.json list different treatments: "
            f"{sorted(set(labels) ^ set(entries))}"
        )
    page = (root / "codebook_template.html").read_text("utf-8")
    cards: list[str] = []
    for group in dict.fromkeys(t["group"] for t in treatments):
        cards.append(f'<h3 class="cb-group">{html.escape(group)}</h3>')
        # the group's introduction, written in the template
        intro = re.search(
            rf"<!--INTRO:{group}-->(.*?)<!--/INTRO-->\n?", page, re.S
        )
        if intro:
            cards.append(intro.group(1))
            page = page.replace(intro.group(0), "")
        nav: list[str] = []
        for t in (t for t in treatments if t["group"] == group):
            safe = html.escape(t["label"])
            nav.append(
                f'<a href="#{slug(t["label"])}">'
                f'<span class="dot dot-{t["severity"]}"></span>{safe}</a>'
            )
            cards.append(treatment_card(t, entries[t["label"]], labels))
        page = page.replace(f"__NAV_{group}__", "\n    ".join(nav))
    rows = []
    for sev in SEVERITIES:
        names = ", ".join(
            f'<a href="#{slug(t["label"])}">{html.escape(t["label"])}</a>'
            for t in treatments
            if t["severity"] == sev
        )
        rows.append(
            f'<tr><td><span class="chip sev-{sev}">'
            f'<span class="dot dot-{sev}"></span>'
            f'<span class="chip-label">{sev}</span></span></td>'
            f"<td>{SEVERITY_MEANING[sev]}</td><td>{names}</td></tr>"
        )
    page = page.replace("__SEVERITY_ROWS__", "".join(rows))
    page = page.replace("__TREATMENTS__", "\n".join(cards))
    return finish_page(page, style, "codebook_template.html")


def app_page(root: Path, style: str, template: str, script: str) -> str:
    """A page that shows cases: its template, with common.js and its own
    script inlined and the opinion allowlists filled in."""
    page = (root / template).read_text("utf-8")
    code = "\n".join(
        (root / name).read_text("utf-8") for name in ("common.js", script)
    )
    page = page.replace("__SCRIPT__", code)
    for placeholder, values in (
        ("__SAFE_TAGS__", ALLOWED_TAGS),
        ("__DROP_TAGS__", REMOVED_TAGS),
        ("__SAFE_ATTRS__", [*ALLOWED_ATTRS, "data-mention-id"]),
        ("__SAFE_CLASSES__", ALLOWED_CLASSES),
    ):
        page = page.replace(placeholder, json.dumps(values))
    return finish_page(page, style, template)


def build_site(root: Path) -> None:
    """Write dist/: the annotator page, the compare page, the code book
    and the fonts."""
    treatments = load_treatments(root / "treatments.json")
    style = (root / "style.css").read_text("utf-8")
    pages = {
        "index.html": app_page(root, style, "template.html", "app.js"),
        "compare.html": app_page(
            root, style, "compare_template.html", "compare.js"
        ),
        "codebook.html": codebook_page(root, treatments, style),
    }

    dist = root / "dist"
    if dist.exists():
        shutil.rmtree(dist)
    dist.mkdir()
    for name, page in pages.items():
        (dist / name).write_text(page, "utf-8")
    shutil.copytree(root / "fonts", dist / "fonts")
    sizes = ", ".join(
        f"{name} {len(page) // 1024} KB" for name, page in pages.items()
    )
    print(f"site: {dist} ({sizes})")


# ------------------------------------------------------------ the packages


def answered(folder: Path) -> int:
    """How many mentions in a package folder already carry an answer."""
    count = 0
    for path in folder.glob("*.json"):
        try:
            records = json.loads(path.read_text("utf-8"))["records"]
            count += sum(1 for r in records if r["updated_at"])
        except (ValueError, KeyError, TypeError):
            continue
    return count


def write_package(
    package: PackageSpec,
    title: str,
    treatments: list[Treatment],
    cases: dict[tuple[int, int], dict[str, Any]],
    folder: Path,
    built_at: str,
) -> None:
    """Write a package's blank case files, replacing the folder in one
    step so a failure cannot leave it half written."""
    staging = folder.with_name(f".tmp-{folder.name}")
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    for position, spec in enumerate(package["cases"], start=1):
        case = cases[spec["opinion_id"], spec["target_cited_id"]]
        payload = {
            "schema": SCHEMA,
            "package_id": package["package_id"],
            "position": position,
            "title": title,
            "built_at": built_at,
            "annotator": "",
            "saved_at": None,
            "records": [],
            "treatments": treatments,
            "case": case,
        }
        (staging / f"{case['case_id']}.json").write_text(
            json.dumps(payload, indent=1), "utf-8"
        )
    if folder.exists():
        shutil.rmtree(folder)
    staging.replace(folder)


def packages_to_build(
    root: Path, config: Config, named: list[str], force: bool
) -> list[PackageSpec]:
    """New packages, plus the named existing ones that may be rewritten."""
    known = {package["package_id"] for package in config["packages"]}
    unknown = sorted(set(named) - known)
    if unknown:
        raise BuildError(f"--packages: not in packages.json: {unknown}")
    todo: list[PackageSpec] = []
    for package in config["packages"]:
        folder = root / "packages" / package["package_id"]
        if not folder.exists():
            todo.append(package)
        elif package["package_id"] not in named:
            print(f"package: {folder} kept as it is")
        elif (found := answered(folder)) and not force:
            print(
                f"package: {folder} NOT rebuilt: it holds {found} answered "
                "mentions (add --force to overwrite them)"
            )
        else:
            todo.append(package)
    return todo


def build_packages(
    root: Path, config: Config, named: list[str], force: bool
) -> None:
    """Create the packages that do not exist yet, and rewrite the named
    ones. Every case is built before anything is written."""
    todo = packages_to_build(root, config, named, force)
    treatments = load_treatments(root / "treatments.json")
    built_at = datetime.now(UTC).isoformat(timespec="seconds")
    cases: dict[tuple[int, int], dict[str, Any]] = {}
    for package in todo:
        for spec in package["cases"]:
            key = (spec["opinion_id"], spec["target_cited_id"])
            if key not in cases:
                cases[key] = build_case(spec, root / "source")
    for package in todo:
        folder = root / "packages" / package["package_id"]
        write_package(
            package, config["title"], treatments, cases, folder, built_at
        )
        print(f"package: {folder} ({len(package['cases'])} cases)")
        for spec in package["cases"]:
            case = cases[spec["opinion_id"], spec["target_cited_id"]]
            print(
                f"  {case['case_id']}.json: {len(case['mentions'])} "
                f"mentions of {case['target']['case_name']}"
            )


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build the Citator annotator site and the packages."
    )
    parser.add_argument(
        "--site-only",
        action="store_true",
        help="build dist/ only; do not read packages.json or source/",
    )
    parser.add_argument(
        "--packages",
        nargs="+",
        metavar="ID",
        default=[],
        help="rewrite these existing packages (new ones are always built)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="with --packages, also overwrite packages that hold answers",
    )
    args = parser.parse_args(argv)
    if args.force and not args.packages:
        parser.error("--force only makes sense with --packages")
    if args.site_only and args.packages:
        parser.error("--site-only and --packages cannot be combined")
    return args


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    args = parse_args(argv)
    try:
        build_site(root)
        if args.site_only:
            return 0
        if not (root / "packages.json").exists():
            print("packages: none built (there is no packages.json)")
            return 0
        config = load_config(root / "packages.json")
        build_packages(root, config, args.packages, args.force)
    except (BuildError, ConfigError) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
