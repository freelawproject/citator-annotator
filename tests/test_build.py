"""build.py: the opinion parser, the site build and the package rules."""

import json
import re
from pathlib import Path

import pytest

import build
from build import BuildError, OpinionParser
from shared import SCHEMA

MENTIONS = [
    "735 F.2d 725",
    "Torniero",
    "Torniero",
    "Id. at 733",
    "Torniero",
    "Torniero",
    "735 F.2d 725, 729",
]


def parse(markup: str, target: str = "1") -> tuple[str, str, list[str]]:
    parser = OpinionParser(target)
    parser.feed(markup)
    parser.close()
    body, plain, mentions = parser.finish()
    for mention in mentions:
        assert (
            plain[mention["char_start"] : mention["char_end"]]
            == mention["text"]
        )
    return body, plain, [m["text"] for m in mentions]


def cite(text: str, cited: str = "1") -> str:
    return (
        f'<span class="citation" data-id="{cited}"><a href="/opinion/{cited}/x/"'
        f' aria-description="Citation for case: Case Name {cited}">{text}</a></span>'
    )


def test_mentions_are_numbered_in_document_order() -> None:
    body, _, texts = parse(
        f"<p>See {cite('1 U.S. 1')}; {cite('2 U.S. 2', '9')}; {cite('Id.')}</p>"
    )
    assert texts == ["1 U.S. 1", "Id."]
    assert 'data-mention-id="m1"' in body and 'data-mention-id="m2"' in body
    assert body.count("data-mention-id") == 2


def test_citation_links_are_unwrapped_but_footnote_links_stay() -> None:
    body, _, _ = parse(
        f'<p>{cite("1 U.S. 1")}<a class="footnote" href="#fn1">1</a></p>'
    )
    assert "courtlistener" not in body and "/opinion/" not in body
    assert '<a class="footnote" href="#fn1">1</a>' in body
    assert ">1 U.S. 1</span>" in body


def test_scripts_and_event_handlers_are_removed() -> None:
    body, plain, _ = parse(
        f'<p onclick="x()" style="color:red" class="citation evil">a'
        f"<script>bad()</script><style>p{{}}</style>"
        f'<a href="javascript:bad()">b</a><font>c</font></p>{cite("1 U.S. 1")}'
    )
    assert "bad" not in body and "onclick" not in body and "style" not in body
    assert "evil" not in body and '<p class="citation">' in body
    assert plain.startswith("abc")


def test_a_void_removed_tag_does_not_swallow_the_rest() -> None:
    _, plain, texts = parse(
        f'<p>a<embed src="x"><img src="y">b</p><p>{cite("1 U.S. 1")}</p>'
    )
    assert plain.split() == ["ab", "1", "U.S.", "1"]
    assert texts == ["1 U.S. 1"]


def test_an_unclosed_citation_is_closed_with_its_paragraph() -> None:
    body, _, texts = parse(
        '<p>See <span class="citation" data-id="1"><a href="/o/">1 U.S. 1</a></p><p>after</p>'
    )
    assert texts == ["1 U.S. 1"]
    assert body.count("<span") == body.count("</span>") == 1


def test_stray_end_tags_are_ignored() -> None:
    body, _, _ = parse(f"<p>{cite('1 U.S. 1')}</span></div> tail</p>")
    assert body.count("</span>") == 1 and "</div>" not in body


def test_an_empty_mention_is_an_error() -> None:
    with pytest.raises(BuildError, match="m1 has no text"):
        parse('<p>x<span class="citation" data-id="1"></span>y</p>')


def test_unwrapped_blocks_still_separate_words() -> None:
    _, plain, _ = parse(f"<dl><dd>foo</dd><dd>bar</dd></dl>{cite('1 U.S. 1')}")
    assert plain.startswith("foo bar")


def test_text_is_escaped() -> None:
    body, _, _ = parse(f"<p>a &amp; b &lt;script&gt;</p>{cite('1 U.S. 1')}")
    assert "a &amp; b &lt;script&gt;" in body


def test_the_fixture_opinion_gives_the_expected_mentions(built: Path) -> None:
    case = json.loads(
        (built / "packages" / "test-pack" / "725046-436234.json").read_text(
            "utf-8"
        )
    )
    details = case["case"]
    assert case["schema"] == SCHEMA and case["records"] == []
    assert [m["text"] for m in details["mentions"]] == MENTIONS
    assert (
        details["target"]["case_name"] == "United States v. John J. Torniero"
    )
    assert details["target"]["citation"] == "735 F.2d 725"
    assert details["citing"]["opinion_type"] == "Lead opinion"
    assert details["citing"]["opinion_part"] == "majority"
    links = re.findall(r"<a [^>]*>", details["html"])
    assert links and all('href="#' in link for link in links)
    assert "courtlistener" not in details["html"]
    assert all(
        set(a) == {"cited_id", "case_name"} for a in details["authorities"]
    )


def test_a_cited_case_without_details_falls_back_to_its_name(
    built: Path,
) -> None:
    case = json.loads(
        (built / "packages" / "test-pack" / "725046-535689.json").read_text(
            "utf-8"
        )
    )
    assert case["case"]["target"] == {
        "cited_id": "535689",
        "case_name": "United States v. Robert Gerald Knott",
        "url": "",
    }


def test_building_twice_gives_the_same_opinion(project: Path) -> None:
    spec = {"opinion_id": 725046, "target_cited_id": 436234}
    first = build.build_case(spec, project / "source")  # type: ignore[arg-type]
    second = build.build_case(spec, project / "source")  # type: ignore[arg-type]
    assert first["html_sha256"] == second["html_sha256"]
    assert first["plain_sha256"] == second["plain_sha256"]


def test_site_only_needs_no_cases(project: Path) -> None:
    (project / "packages.json").unlink()
    assert build.main(["--site-only"], root=project) == 0
    page = (project / "dist" / "index.html").read_text("utf-8")
    compare = (project / "dist" / "compare.html").read_text("utf-8")
    codebook = (project / "dist" / "codebook.html").read_text("utf-8")
    for text in (page, compare, codebook):
        assert "__" not in text.replace("__proto__", "")
        assert 'url("/' not in text and "http://" not in text
        assert (
            "Content-Security-Policy" in text and "script-src 'sha256-" in text
        )
    assert codebook.count('class="cb-card"') == 20
    assert (project / "dist" / "fonts" / "Inter-Regular.woff2").exists()
    assert not (project / "packages").exists()


def test_existing_packages_are_kept(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert build.main([], root=project) == 0
    file = project / "packages" / "test-pack" / "725046-436234.json"
    case = json.loads(file.read_text("utf-8"))
    case["annotator"] = "Test Annotator"
    case["records"] = [{"updated_at": "2026-01-01T00:00:00Z"}]
    file.write_text(json.dumps(case), "utf-8")

    assert build.main([], root=project) == 0
    assert "kept as it is" in capsys.readouterr().out
    assert json.loads(file.read_text("utf-8"))["annotator"] == "Test Annotator"

    assert build.main(["--packages", "test-pack"], root=project) == 0
    assert "NOT rebuilt: it holds 1 answered" in capsys.readouterr().out
    assert json.loads(file.read_text("utf-8"))["annotator"] == "Test Annotator"

    assert (
        build.main(["--packages", "test-pack", "--force"], root=project) == 0
    )
    assert json.loads(file.read_text("utf-8"))["annotator"] == ""


def test_a_failed_rebuild_leaves_the_package_alone(project: Path) -> None:
    assert build.main([], root=project) == 0
    folder = project / "packages" / "test-pack"
    before = sorted(p.name for p in folder.iterdir())
    (project / "source" / "725046.html").unlink()
    assert build.main(["--packages", "test-pack"], root=project) == 1
    assert sorted(p.name for p in folder.iterdir()) == before


def test_bad_arguments_and_config_are_reported(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert build.main(["--packages", "no-such"], root=project) == 1
    assert "not in packages.json" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        build.main(["--force"], root=project)
    config = json.loads((project / "packages.json").read_text("utf-8"))
    config["packages"][0]["package_id"] = "../escape"
    (project / "packages.json").write_text(json.dumps(config), "utf-8")
    assert build.main([], root=project) == 1
    assert "package_id" in capsys.readouterr().err


def test_the_code_book_must_match_the_treatments(project: Path) -> None:
    entries = json.loads((project / "codebook.json").read_text("utf-8"))
    del entries["Cited by"]
    (project / "codebook.json").write_text(json.dumps(entries), "utf-8")
    assert build.main(["--site-only"], root=project) == 1
