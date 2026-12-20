"""The compare page, driven in a real browser with two answered copies of
the built package."""

import json
import zipfile
from pathlib import Path
from typing import Any

from playwright.sync_api import Page, expect

import summarize
from tests.test_site import (
    FIRST,
    SECOND,
    open_by_choosing,
    option,
    start,
    zipped,
)

Answers = dict[str, dict[str, Any]]


def treat(*picked: str, **more: Any) -> dict[str, Any]:
    """An answer: treatment labels, a trailing * marking another court."""
    return {
        "treatments": [
            {
                "label": label.rstrip("*"),
                "class": "recognized" if label.endswith("*") else "applied",
            }
            for label in picked
        ],
        **more,
    }


def answer(folder: Path, name: str, annotator: str, answers: Answers) -> None:
    """Write answers into one case file, as the annotator page would. The
    opinion is made a combined one, so each answer says which part."""
    path = folder / name
    payload = json.loads(path.read_text("utf-8"))
    case = payload["case"]
    case["citing"]["opinion_part"] = None
    payload["annotator"] = annotator
    payload["saved_at"] = "2026-12-01T10:00:00.000Z"
    payload["records"] = [
        {
            "case_id": case["case_id"],
            "html_sha256": case["html_sha256"],
            "mention_id": m["mention_id"],
            "mention_index": m["index"],
            "mention_text": m["text"],
            "resolution": "as_tagged",
            "resolved_cited_id": case["target"]["cited_id"],
            "corrected_text": "",
            "opinion_part": "majority",
            "treatments": [],
            "note": "",
            "updated_at": "2026-12-01T10:00:00.000Z",
            **answers[m["mention_id"]],
        }
        for m in case["mentions"]
        if m["mention_id"] in answers
    ]
    path.write_text(json.dumps(payload), "utf-8")


def two_copies(package: Path, tmp_path: Path) -> tuple[Path, Path]:
    """Alice's copy as a folder (zipped where it is used) and Bob's as
    a zip."""
    answer(
        package,
        FIRST,
        "Alice",
        {
            "m1": treat("Cited by"),
            "m2": treat("Distinguished by", note="Different facts."),
            "m3": treat("Overruled by"),
            "m4": {"resolution": "not_a_citation", "resolved_cited_id": None},
            "m5": treat("Cited by"),
            "m7": treat("Cited by", opinion_part="concurrence"),
        },
    )
    answer(package, SECOND, "Alice", {"m1": treat("Cited by")})
    bob = tmp_path / "bob" / "test-pack"
    bob.mkdir(parents=True)
    for name in (FIRST, SECOND):
        (bob / name).write_text((package / name).read_text("utf-8"), "utf-8")
    answer(
        bob,
        FIRST,
        "Bob",
        {
            "m1": treat("Cited by"),
            "m2": treat("Criticized by"),
            "m3": treat("Overruled by*"),
            "m4": treat("Cited by"),
            "m7": treat("Cited by"),
        },
    )
    answer(bob, SECOND, "Bob", {"m1": treat("Cited by")})
    archive = tmp_path / "bob.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as out:
        for path in sorted(bob.iterdir()):
            out.write(path, f"test-pack/{path.name}")
    return package, archive


def choose_zip(page: Page, slot: int, archive: Path) -> None:
    page.set_input_files(f"#slot{slot} [data-role=zipInput]", str(archive))


def test_two_packages_side_by_side(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    alice, bob = two_copies(package, tmp_path)
    page.goto(site_url)
    expect(page.locator("#compareLink")).to_have_attribute(
        "href", "compare.html#home"
    )
    page.goto(site_url + "compare.html")
    expect(page.locator("#compareBtn")).to_be_disabled()
    choose_zip(page, 0, zipped(alice))
    expect(page.locator("#slot0 [data-role=who]")).to_have_text("Alice")
    expect(page.locator("#slot0 [data-role=done]")).to_have_text(
        "7 of 11 mentions answered"
    )
    choose_zip(page, 1, bob)
    expect(page.locator("#slot1 [data-role=who]")).to_have_text("Bob")
    page.click("#compareBtn")

    # the tips come up the first time, and point around the page
    expect(page.locator("#tipCount")).to_have_text("Tip 1 of 9")
    page.click("#tipNext")
    # the figures and "Show details" are ringed together
    expect(page.locator("#tipRing")).to_be_visible()
    page.click("#tipSkip")
    page.click("#tipsBtn")
    expect(page.locator("#tipCount")).to_have_text("Tip 2 of 9")
    page.click("#tipSkip")

    tiles = page.locator(".cmp-tile")
    expect(tiles).to_have_text(
        [
            "11mentions in 2 cases",
            "2same",
            "5different",
            "4not answered",
            "29%agreement",
            "0 of 5differing mentions adjudicated",
        ]
    )
    # the detail opens over the page and closes again
    expect(page.locator("#statsMore")).to_be_hidden()
    page.click("#statsBtn")
    expect(page.locator("#statsLead")).to_contain_text("of the 7 mentions")
    expect(page.locator("#kindTable td:first-child")).to_have_text(
        [
            "The treatments",
            "Which court applied a treatment",
            "Which case the mention refers to",
            "The part of the opinion",
            "Only Alice answered",
        ]
    )
    expect(page.locator("#whoTable tr").nth(2)).to_have_text("Bob6 of 115")
    page.locator("#caseTable button").nth(1).click()
    expect(page.locator("#statsMore")).to_be_hidden()
    expect(page.locator("#caseCount")).to_have_text("Case 2 of 2")
    page.keyboard.press("Shift+ArrowLeft")
    page.keyboard.press("ArrowRight")
    # it opens on the first difference
    expect(page.locator("#popNum")).to_have_text("2")
    expect(page.locator("#popStatus")).to_have_text("Different")
    expect(page.locator("#popWhy")).to_have_text(
        "They differ on the treatments"
    )
    grid = page.locator(".cmp-grid")
    first, second = page.locator(".cmp-c0"), page.locator(".cmp-c1")
    picks = page.locator(".cmp-pick")
    foot = page.locator(".cmp-final.cmp-last")
    head = page.locator(".cmp-final.cmp-head")
    expect(page.locator(".cmp-head")).to_have_text(
        ["Alice", "Bob", "Final answerTick the treatments to keep"]
    )
    expect(first.filter(has_text="Note")).to_contain_text("Different facts.")
    # one row for each treatment either picked; what differs is outlined,
    # and the row stays empty for the annotator who did not pick it
    expect(first.locator(".cmp-only")).to_have_text("Distinguished by")
    expect(second.locator(".cmp-only")).to_have_text("Criticized by")
    # the final answer takes what they agree on; a treatment only one of
    # them picked is there to click, and is left out if it is not
    expect(page.locator(".cmp-final").nth(1)).to_have_text(
        "In theMajority or lead opinionboth"
    )
    expect(picks).to_have_text(
        [
            "Distinguished bythis courtonly Alice",
            "Criticized bythis courtonly Bob",
        ]
    )
    expect(page.locator(".cmp-pick.is-check")).to_have_count(2)
    expect(foot.locator(".cmp-way")).to_have_text(
        ["Use Alice’s 1", "Use Bob’s 2", "Enter my own 0"]
    )
    # the row is marked with a dash for the annotator who did not pick it
    expect(second.locator(".cmp-dash")).to_have_count(1)

    summaries = page.locator("#mentionList small")
    expect(summaries.nth(0)).to_have_text("Same: Cited by")
    expect(summaries.nth(2)).to_have_text(
        "Different: which court applied a treatment"
    )
    expect(summaries.nth(3)).to_have_text(
        "Different: which case the mention refers to"
    )
    expect(summaries.nth(4)).to_have_text("Different: only Alice answered")
    expect(summaries.nth(5)).to_have_text("Not answered")
    expect(summaries.nth(6)).to_have_text("Different: the part of the opinion")
    expect(page.locator("#opinion .mention.done")).to_have_count(1)
    expect(page.locator("#opinion .mention.unanswered")).to_have_count(1)

    # d walks the differences; the last one switches the button off
    page.keyboard.press("d")
    expect(page.locator("#popNum")).to_have_text("3")
    # same treatment, different court: only the court is outlined
    expect(first.locator(".cmp-only")).to_have_text("this court")
    expect(second.locator(".cmp-only")).to_have_text("another court")
    # in the final answer the treatment shows once; only the court is chosen
    expect(page.locator(".cmp-settle .chip")).to_have_text("Overruled by")
    expect(picks).to_have_text(["this courtAlice", "another courtBob"])
    expect(head).to_have_text(
        "Final answerChoose one: the court for Overruled by"
    )
    page.keyboard.press("d")
    expect(picks).to_have_text(
        [
            "Not a citation to any caseAlice",
            "United States v. John J. TornieroBob",
        ]
    )
    # Bob's treatment waits until the case is settled
    expect(page.locator(".cmp-pick.is-radio")).to_have_count(2)
    expect(head).to_have_text("Final answerChoose one: Refers to")
    expect(grid).to_contain_text("Choose the case first")
    # a mention only one of them answered is a difference too
    page.keyboard.press("d")
    expect(page.locator("#popNum")).to_have_text("5")
    expect(page.locator("#popWhy")).to_have_text(
        "Only Alice answered this mention"
    )
    expect(page.locator(".cmp-head").nth(1)).to_have_text("BobNo answer")
    expect(first.locator(".cmp-only")).to_have_text("Cited by")
    expect(second.locator(".cmp-only")).to_have_count(0)
    expect(picks).to_have_text("Cited byonly Alice")
    page.keyboard.press("d")
    expect(page.locator("#popNum")).to_have_text("7")
    expect(first.locator(".cmp-only")).to_have_text("Concurrence")
    expect(second.locator(".cmp-only")).to_have_text(
        "Majority or lead opinion"
    )
    expect(page.locator("#diffBtn")).to_be_disabled()
    expect(page.locator("#diffBtn")).to_have_text("No more differences")
    page.keyboard.press("Shift+D")
    expect(page.locator("#popNum")).to_have_text("5")

    # the arrows move through mentions and cases
    page.keyboard.press("Shift+ArrowRight")
    expect(page.locator("#caseCount")).to_have_text("Case 2 of 2")
    expect(page.locator("#popStatus")).to_have_text("Same")
    expect(head).to_have_text("Final answerboth gave this answer")
    expect(foot.locator(".cmp-way")).to_have_count(0)
    expect(picks).to_have_count(0)
    expect(page.locator(".cmp-only")).to_have_count(0)
    page.keyboard.press("ArrowRight")
    expect(page.locator("#popStatus")).to_have_text("No answers")
    expect(page.locator(".cmp-why")).to_have_text(
        "Neither annotator answered this mention."
    )

    # nothing was written to either copy
    assert json.loads((alice / FIRST).read_text("utf-8"))["annotator"] == (
        "Alice"
    )
    page.click("#againBtn")
    expect(page.locator("#cmpTitle")).to_be_visible()


def load_both(page: Page, site_url: str, alice: Path, bob: Path) -> None:
    page.goto(site_url + "compare.html")
    choose_zip(page, 0, zipped(alice))
    choose_zip(page, 1, bob)
    expect(page.locator("#slot1 [data-role=who]")).to_have_text("Bob")
    page.click("#compareBtn")
    page.locator("#tipSkip").click()


def test_adjudicating_the_differences(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    alice, bob = two_copies(package, tmp_path)
    load_both(page, site_url, alice, bob)
    summaries = page.locator("#mentionList small")

    def pick(item: str, side: int) -> None:
        page.click(f'.cmp-pick[data-item="{item}"][data-side="{side}"]')

    final = page.locator(".cmp-grid")

    # mention 2: each picked a treatment the other did not. Taking one is
    # enough: the one not clicked is left out
    pick("t:Distinguished by", 0)
    expect(page.locator("#popStatus")).to_have_text("Adjudicated")
    expect(summaries.nth(1)).to_have_text(
        "Different: the treatments · adjudicated"
    )
    expect(final).to_contain_text("✓ settled")
    expect(page.locator(".cmp-tile").last).to_have_text(
        "1 of 5differing mentions adjudicated"
    )
    # mention 3: same treatment, different court; 2 accepts all of Bob's
    page.keyboard.press("d")
    page.keyboard.press("2")
    expect(page.locator(".cmp-pick.is-yes")).to_have_text("another courtBob")
    # mention 4: accepting Bob's case brings his treatment into play
    page.keyboard.press("d")
    expect(page.locator(".cmp-pick")).to_have_count(2)
    expect(final).to_contain_text("Choose one: Refers to")
    pick("refers", 1)
    expect(page.locator(".cmp-pick")).to_have_count(3)
    pick("t:Cited by", 1)
    page.fill("#adjNote", "Bob has it right.")
    page.keyboard.press("Escape")
    # mention 5: only Alice answered; accepting again undoes it
    page.keyboard.press("d")
    page.keyboard.press("1")
    expect(page.locator("#popStatus")).to_have_text("Adjudicated")
    pick("t:Cited by", 0)
    expect(page.locator("#popStatus")).to_have_text("Different")
    # mention 7: neither is right, so the adjudicator gives the answer
    page.keyboard.press("d")
    page.keyboard.press("0")
    page.click('[data-own="Cited by"]')  # both had picked it: take it off
    page.click('[data-own="Limited by"]')
    page.click('[data-court="Limited by"][data-class="recognized"]')
    page.select_option("#ownPart", "dissent")
    expect(page.locator("#popStatus")).to_have_text("Adjudicated")
    expect(final).to_contain_text("✓ your own answer")
    # the answer fills the final answer's rows as it is given
    rows = page.locator(".cmp-cell.cmp-final:not(.cmp-head):not(.cmp-last)")
    expect(rows).to_contain_text(["Dissent", "–", "Limited by"])
    expect(rows.last).to_contain_text("another court")

    # opening the page again goes straight back to the same two packages,
    # the same mention and the choices made
    page.reload()
    expect(page.locator("#popNum")).to_have_text("7")
    expect(page.locator(".cmp-tile").last).to_have_text(
        "4 of 5differing mentions adjudicated"
    )
    expect(page.locator('[data-own="Limited by"]')).to_have_attribute(
        "aria-pressed", "true"
    )

    # the name is asked for, then the adjudicated package downloads
    page.click("#finalBtn")
    expect(page.locator("#noticeMsg")).to_contain_text("adjudicator's name")
    page.fill("#adjName", "Carol")
    with page.expect_download() as download:
        page.click("#finalBtn")
    assert download.value.suggested_filename == "test-pack-adjudicated.zip"
    expect(page.locator("#noticeMsg")).to_contain_text(
        "1 mention still has a difference to settle"
    )
    out = tmp_path / "final"
    with zipfile.ZipFile(download.value.path()) as archive:
        archive.extractall(out)
    path = out / "test-pack-adjudicated" / FIRST
    payload = summarize.load_case(path)
    assert payload is not None  # a case file like any other
    assert payload["annotator"] == "Carol"
    assert payload["adjudicated"] == {"first": "Alice", "second": "Bob"}
    records = {r["mention_id"]: r for r in payload["records"]}
    got = {
        key: (
            r["adjudication"]["decision"],
            sorted((t["label"], t["class"]) for t in r["treatments"]),
        )
        for key, r in records.items()
    }
    assert got == {
        "m1": ("agreed", [("Cited by", "applied")]),
        "m2": ("adjudicated", [("Distinguished by", "applied")]),
        "m3": ("adjudicated", [("Overruled by", "recognized")]),
        "m4": ("adjudicated", [("Cited by", "applied")]),
        "m5": ("undecided", []),
        "m6": ("unanswered", []),
        "m7": ("own", [("Limited by", "recognized")]),
    }
    assert records["m7"]["opinion_part"] == "dissent"
    assert records["m2"]["note"] == "Different facts."
    assert records["m3"]["adjudication"]["choices"] == [
        {
            "difference": "Overruled by",
            "taken": "another court",
            "from": "second",
        }
    ]
    assert records["m4"]["adjudication"]["note"] == "Bob has it right."
    assert records["m5"]["updated_at"] is None
    groups, _, _ = summarize.collect([out])
    assert (groups[0].annotator, groups[0].done) == ("Carol", 6)


def test_another_annotators_answers_are_asked_about_first(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_by_choosing(page, package)
    option(page, "Limited by")
    _, bob = two_copies(package, tmp_path)
    page.set_input_files("#zipInput", str(bob))
    expect(page.locator("#leaveTitle")).to_have_text(
        "These answers are from someone else"
    )
    expect(page.locator("#leaveText")).to_contain_text("saved by Bob")
    page.click("#leaveCancel")
    expect(page.locator("#annotatorName")).to_have_value("Test Annotator")
    expect(page.locator("#progressText")).to_have_text("1 of 11 mentions done")
    # going ahead combines the two, under the name in the file
    page.set_input_files("#zipInput", str(bob))
    page.click("#leaveOpen")
    expect(page.locator("#annotatorName")).to_have_value("Bob")
    expect(page.locator("#progressText")).to_have_text("6 of 11 mentions done")


def test_moving_between_the_pages_lands_on_their_start_pages(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    alice, bob = two_copies(package, tmp_path)
    # a package is open in the annotator, and a comparison is under way
    page.goto(site_url)
    open_by_choosing(page, package)
    load_both(page, site_url, alice, bob)
    expect(page.locator("main")).to_be_visible()

    # the site title leads to the annotator's welcome page, not into it
    assert page.get_attribute("a.brand", "href") == "index.html#home"
    page.click("a.brand")
    expect(page.locator("#homeTitle")).to_be_visible()
    expect(page.locator("main")).to_be_hidden()
    expect(page.locator("#homeContinue")).to_be_visible()
    assert "#home" not in page.url

    # and "Compare packages", in the same tab, to the compare start page,
    # with the packages at hand
    assert page.get_attribute("#compareLink", "target") is None
    assert page.get_attribute("#codebookLink", "target") == "_blank"
    page.click("#compareLink")
    expect(page.locator("#cmpTitle")).to_be_visible()
    expect(page.locator("main")).to_be_hidden()
    expect(page.locator("#slot0 [data-role=who]")).to_have_text("Alice")
    expect(page.locator("#compareBtn")).to_be_enabled()


def test_the_packages_can_be_forgotten(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    alice, bob = two_copies(package, tmp_path)
    load_both(page, site_url, alice, bob)
    page.click("#againBtn")
    page.reload()
    # back on the start page, with both packages still there
    expect(page.locator("#slot0 [data-role=who]")).to_have_text("Alice")
    expect(page.locator("#slot1 [data-role=what]")).to_contain_text(
        "Choose it again to read it afresh"
    )
    expect(page.locator("#compareBtn")).to_be_enabled()
    page.click("#forgetBtn")
    expect(page.locator("#slot0 [data-role=status]")).to_be_hidden()
    page.evaluate("ready")
    expect(page.locator("#compareBtn")).to_be_disabled()
    expect(page.locator("#forgetBtn")).to_be_hidden()


def test_packages_that_cannot_be_compared(
    page: Page, site_url: str, package: Path, tmp_path: Path, errors: list[str]
) -> None:
    page.goto(site_url + "compare.html")

    broken = tmp_path / "broken.zip"
    broken.write_bytes(b"not a zip file at all")
    choose_zip(page, 0, broken)
    expect(page.locator("#slot0 [data-role=error]")).to_contain_text(
        "could not be read"
    )
    empty = tmp_path / "empty.zip"
    with zipfile.ZipFile(empty, "w") as out:
        out.writestr("notes.json", "{}")
    choose_zip(page, 0, empty)
    expect(page.locator("#slot0 [data-role=error]")).to_contain_text(
        "None of the files in that zip are case files"
    )
    expect(page.locator("#compareBtn")).to_be_disabled()

    # a stored zip, as "Download results" makes, of another set of cases
    other = tmp_path / "other.zip"
    with zipfile.ZipFile(other, "w", zipfile.ZIP_STORED) as out:
        for name in (FIRST, SECOND):
            payload = json.loads((package / name).read_text("utf-8"))
            payload["case"]["case_id"] = "x" + payload["case"]["case_id"]
            out.writestr(f"test-pack/{name}", json.dumps(payload))
    choose_zip(page, 0, zipped(package))
    expect(page.locator("#compareWarn")).to_have_text(
        "The first package has no answers in it."
    )
    choose_zip(page, 1, other)
    expect(page.locator("#slot1 [data-role=who]")).to_have_text(
        "No annotator name"
    )
    page.click("#compareBtn")
    expect(page.locator("#compareError")).to_contain_text("no case in common")
    expect(page.locator("main")).to_be_hidden()
