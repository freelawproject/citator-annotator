"""The annotator page of the built site, driven in a real browser.

A package is a zip file: each test zips its own copy of the built package
and hands it to the page's file chooser.
"""

import json
import re
import zipfile
from pathlib import Path
from typing import Any

from playwright.sync_api import Page, expect

FIRST = "725046-436234.json"
SECOND = "725046-535689.json"


def start(page: Page, site_url: str) -> None:
    page.goto(site_url)
    page.evaluate("ready")


def zipped(package: Path) -> Path:
    """The package folder as the zip file an annotator is sent."""
    archive = package.parent / f"{package.name}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as out:
        for path in sorted(package.iterdir()):
            out.write(path, f"{package.name}/{path.name}")
    return archive


def open_by_choosing(page: Page, package: Path) -> None:
    with page.expect_file_chooser() as chooser:
        page.click("#homeOpen")
    chooser.value.set_files(str(zipped(package)))
    expect(page.locator("#tip")).to_be_visible()
    page.locator("#tipSkip").click()
    page.fill("#annotatorName", "Test Annotator")


def downloaded(page: Page) -> dict[str, Any]:
    """Click "Download results"; return the case files of the zip."""
    with page.expect_download() as download:
        page.click("#exportBtn")
    assert download.value.suggested_filename == "test-pack.zip"
    with zipfile.ZipFile(download.value.path()) as archive:
        return {
            name.removeprefix("test-pack/"): json.loads(archive.read(name))
            for name in archive.namelist()
        }


def option(page: Page, label: str) -> None:
    page.locator("#treatList").get_by_role(
        "button", name=label, exact=True
    ).click()


def test_welcome_page_and_code_book(
    page: Page, site_url: str, errors: list[str]
) -> None:
    start(page, site_url)
    expect(page.locator("#homeTitle")).to_have_text("Welcome")
    expect(page.locator("main")).to_be_hidden()
    expect(page.locator("#codebookLink")).to_be_visible()
    assert page.evaluate("document.fonts.check('14px Inter')")
    assert "desktop or laptop" in page.locator(".home-notes").inner_text()

    # the welcome page asks for nothing but the package
    expect(page.locator(".home-card input")).to_have_count(0)

    page.goto(site_url + "codebook.html")
    expect(page.locator(".cb-card")).to_have_count(20)
    # a treatment is outlined only after a link to it is clicked
    page.goto(site_url + "codebook.html#t-affirmed-by")
    expect(page.locator(".cb-card.landed")).to_have_count(0)
    page.locator('.cb-nav a[href="#t-limited-by"]').click()
    expect(page.locator("#t-limited-by")).to_have_class(re.compile("landed"))
    expect(page.locator(".cb-nav a[aria-current]")).to_have_attribute(
        "href", "#t-limited-by"
    )
    page.locator("#task h2").click()
    expect(page.locator(".cb-card.landed")).to_have_count(0)
    broken = page.evaluate(
        "[...document.querySelectorAll('a[href^=\"#\"]')]"
        ".filter(a => !document.getElementById(a.getAttribute('href').slice(1))).length"
    )
    assert broken == 0


def test_a_combined_opinion_asks_which_part_a_mention_is_in(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    for path in package.glob("*.json"):
        case = json.loads(path.read_text("utf-8"))
        case["case"]["citing"]["opinion_type"] = "Combined opinion"
        case["case"]["citing"]["opinion_part"] = None
        path.write_text(json.dumps(case), "utf-8")
    start(page, site_url)
    open_by_choosing(page, package)
    expect(page.locator("#opType")).to_have_text("Combined opinion")
    expect(page.locator("#opinionPart")).to_have_value("majority")

    page.select_option("#opinionPart", "dissent")
    option(page, "Distinguished by")
    records = downloaded(page)[FIRST]["records"]
    assert records[0]["opinion_part"] == "dissent"
    assert records[1]["opinion_part"] == "majority"
    assert "Dissent · Distinguished by" in page.locator("main").inner_text()


def test_annotating_and_downloading(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_by_choosing(page, package)
    expect(page.locator("#progressText")).to_have_text("0 of 11 mentions done")
    expect(page.locator("#exportLabel")).to_have_text("Download results")
    expect(page.locator("#saveStatus")).to_have_text("")
    expect(page.locator("#annotatorName")).to_have_value("Test Annotator")
    expect(page.locator("#opType")).to_have_text("Lead opinion")
    expect(page.locator("#opinionPart")).to_have_count(0)

    option(page, "Distinguished by")
    option(page, "Overruled by")
    another = page.locator(
        '.court-opt[data-court="Overruled by"][data-class="recognized"]'
    )
    another.click()
    expect(another).to_have_attribute("aria-pressed", "true")
    expect(page.locator('.court-opt[data-court="Cited by"]')).to_have_count(0)
    expect(page.locator("#saveStatus")).to_have_text(
        "1 answer not yet downloaded"
    )

    # a mention retagged to another case takes no treatment
    page.keyboard.press("ArrowRight")
    expect(page.locator("#popCount")).to_contain_text("Mention 2 of 7")
    page.locator('[data-role="change"]').click()
    page.select_option('[data-role="resolution"]', "not_a_citation")
    expect(page.locator("#popStatus")).to_have_text("Not a citation")
    assert page.evaluate("document.getElementById('treatList').inert")
    page.keyboard.press("Escape")  # leave the drop-down

    page.keyboard.press("Shift+ArrowRight")
    expect(page.locator("#caseCount")).to_have_text("Case 2 of 2")
    expect(page.locator("#mTitle")).to_have_text(
        "United States v. Robert Gerald Knott"
    )
    option(page, "Cited by")
    expect(page.locator("#progressText")).to_have_text("3 of 11 mentions done")
    expect(page.locator("#dirtyCount")).to_have_text("3")

    files = downloaded(page)
    first = files[FIRST]
    assert first["annotator"] == "Test Annotator" and first["built_at"]
    assert len(first["records"]) == 7
    assert first["records"][0]["treatments"] == [
        {"label": "Distinguished by", "class": "applied"},
        {"label": "Overruled by", "class": "recognized"},
    ]
    assert first["records"][0]["opinion_part"] == "majority"
    assert first["records"][1]["resolved_cited_id"] is None
    assert files[SECOND]["records"][0]["treatments"][0]["label"] == "Cited by"
    expect(page.locator("#dirtyCount")).to_be_hidden()
    expect(page.locator("#saveStatus")).to_contain_text("Downloaded")

    # a changed name has to be downloaded again
    page.fill("#annotatorName", "New Name")
    expect(page.locator("#dirtyCount")).to_have_text("3")
    files = downloaded(page)
    assert files[FIRST]["annotator"] == "New Name"
    assert files[SECOND]["annotator"] == "New Name"

    # a return visit comes straight back to the package and its answers
    page.reload()
    page.evaluate("ready")
    expect(page.locator("#progressText")).to_have_text("3 of 11 mentions done")
    expect(page.locator("#caseCount")).to_have_text("Case 2 of 2")
    expect(page.locator("#annotatorName")).to_have_value("New Name")


def test_download_mode(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    assert "Download results" in page.locator(".home-steps").inner_text()
    open_by_choosing(page, package)
    expect(page.locator("#noticeMsg")).to_contain_text("kept in this browser")
    expect(page.locator("#exportLabel")).to_have_text("Download results")

    option(page, "Limited by")
    expect(page.locator("#saveStatus")).to_have_text(
        "1 answer not yet downloaded"
    )

    # results carry a name, so a download waits for one
    page.fill("#annotatorName", "")
    page.click("#exportBtn")
    expect(page.locator("#noticeMsg")).to_contain_text("enter your name")
    expect(page.locator("#annotatorName")).to_be_focused()
    page.fill("#annotatorName", "Test Annotator")

    # opening another package first asks about the answer not yet downloaded
    page.click("#loadBtn")
    expect(page.locator("#leaveDialog")).to_be_visible()
    expect(page.locator("#leaveText")).to_contain_text(
        "has not been downloaded yet"
    )
    page.click("#leaveCancel")

    with page.expect_download() as download:
        page.click("#exportBtn")
    assert download.value.suggested_filename == "test-pack.zip"
    with zipfile.ZipFile(download.value.path()) as archive:
        assert sorted(archive.namelist()) == [
            f"test-pack/{FIRST}",
            f"test-pack/{SECOND}",
        ]
        case = json.loads(archive.read(f"test-pack/{FIRST}"))
    assert case["annotator"] == "Test Annotator"
    assert case["records"][0]["treatments"] == [
        {"label": "Limited by", "class": "applied"}
    ]
    expect(page.locator("#saveStatus")).to_contain_text("Downloaded")

    # a return visit brings the package and the answer back from the browser
    page.reload()
    page.evaluate("ready")
    expect(page.locator("#progressText")).to_have_text("1 of 11 mentions done")
    expect(page.locator(".mention-item").first).to_contain_text("Limited by")
    # ... on the mention that was open
    expect(page.locator("#popCount")).to_contain_text("Mention 1 of 7")


def test_a_file_that_is_not_a_package_says_so(
    page: Page, site_url: str, tmp_path: Path, errors: list[str]
) -> None:
    start(page, site_url)
    broken = tmp_path / "broken.zip"
    broken.write_bytes(b"not a zip file at all")
    page.set_input_files("#zipInput", str(broken))
    expect(page.locator("#homeError")).to_contain_text("could not be read")
    other = tmp_path / "other.zip"
    with zipfile.ZipFile(other, "w") as out:
        out.writestr("notes.json", "{}")
    page.set_input_files("#zipInput", str(other))
    expect(page.locator("#homeError")).to_contain_text(
        "None of the files in that zip are case files"
    )
    expect(page.locator("main")).to_be_hidden()


def test_a_reload_stays_on_the_page_that_was_showing(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_by_choosing(page, package)
    # the browser's Back button returns to the welcome page, not off the site
    page.go_back()
    expect(page.locator("#homeTitle")).to_be_visible()
    expect(page.locator("#noticeBanner")).to_be_hidden()
    page.go_forward()
    expect(page.locator("main")).to_be_visible()
    page.locator(".mention-item").nth(2).click()
    # in the package: a reload comes back into it, on the same mention
    page.reload()
    page.evaluate("ready")
    expect(page.locator("main")).to_be_visible()
    expect(page.locator("#popCount")).to_contain_text("Mention 3 of 7")
    # on the welcome page: a reload stays there, with the package at hand
    page.click("#brand")
    page.reload()
    page.evaluate("ready")
    expect(page.locator("#homeTitle")).to_be_visible()
    expect(page.locator("main")).to_be_hidden()
    page.click("#homeContinue")
    expect(page.locator("main")).to_be_visible()
    page.reload()
    page.evaluate("ready")
    expect(page.locator("main")).to_be_visible()


def test_two_tabs_share_their_answers(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_by_choosing(page, package)
    other = page.context.new_page()
    start(other, site_url)
    expect(other.locator("main")).to_be_visible()
    # an answer given in one tab shows in the other, and the other way round
    option(page, "Limited by")
    expect(other.locator("#progressText")).to_have_text(
        "1 of 11 mentions done"
    )
    other.locator(".mention-item").nth(1).click()
    option(other, "Cited by")
    expect(page.locator("#progressText")).to_have_text("2 of 11 mentions done")
    # so neither tab's download is missing the other's answer
    records = downloaded(page)[FIRST]["records"]
    assert [bool(r["updated_at"]) for r in records[:3]] == [True, True, False]
    other.close()


def test_opinion_has_no_links_out(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_by_choosing(page, package)
    hrefs = page.evaluate(
        "[...document.querySelectorAll('#opinion a')].map(a => a.getAttribute('href'))"
    )
    assert hrefs and all(href.startswith("#op-") for href in hrefs)
    for link in ("#opLink a", "#mLink a"):
        expect(page.locator(link)).to_have_attribute(
            "href", re.compile(r"^https://www\.courtlistener\.com/opinion/")
        )
    # the second case has no CourtListener details, so it gets no link
    page.click("#caseNext")
    expect(page.locator("#mLink a")).to_have_count(0)


def test_a_hostile_case_file_cannot_run_script(
    page: Page, site_url: str, package: Path
) -> None:
    path = package / FIRST
    case = json.loads(path.read_text("utf-8"))
    case["case"]["html"] += (
        '<img src="x" onerror="window.HACKED=1"><script>window.HACKED=2</script>'
        '<a href="javascript:window.HACKED=3">click</a>'
        '<p id="pop" class="toast show" onclick="window.HACKED=4">overlay</p>'
        '<span data-mention-id="m99">unknown</span>'
    )
    case["case"]["citing"]["url"] = "javascript:window.HACKED=5"
    path.write_text(json.dumps(case), "utf-8")
    # While the file is cleaned, the browser logs each inline handler its
    # security policy refuses, so this test watches for thrown errors only.
    thrown: list[str] = []
    page.on("pageerror", lambda err: thrown.append(str(err)))

    start(page, site_url)
    open_by_choosing(page, package)
    expect(page.locator("#opTitle")).to_have_text(
        "United States v. Felix Garcia"
    )
    expect(page.locator("#opLink a")).to_have_count(0)
    expect(
        page.locator("#opinion img, #opinion script, #opinion .toast")
    ).to_have_count(0)
    expect(page.locator('#opinion a[href^="javascript"]')).to_have_count(0)
    assert page.evaluate("document.querySelectorAll('#pop').length") == 1
    page.get_by_text("unknown").click()
    page.get_by_text("overlay").click()
    assert page.evaluate("window.HACKED") is None
    assert thrown == []


def test_tips_and_keyboard(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    with page.expect_file_chooser() as chooser:
        page.click("#homeOpen")
    chooser.value.set_files(str(zipped(package)))

    expect(page.locator("#tipCount")).to_have_text("Tip 1 of 13")
    page.click("#tipNext")
    expect(page.locator("#codebookLink")).to_have_class(
        re.compile("tip-target")
    )
    page.click("#tipNext")
    page.click("#tipSkip")
    page.click("#tipsBtn")
    expect(page.locator("#tipCount")).to_have_text("Tip 3 of 13")
    page.click("#tipRestart")
    expect(page.locator("#tipCount")).to_have_text("Tip 1 of 13")
    page.click("#tipSkip")

    # a mention is reachable and usable from the keyboard alone
    page.locator('[data-mention-id="m3"]').focus()
    page.keyboard.press("Enter")
    expect(page.locator("#popCount")).to_contain_text("Mention 3 of 7")
    first = page.locator("#treatList .picker-opt").first
    expect(first).to_be_focused()
    page.keyboard.press("Tab")
    page.keyboard.press("Tab")
    page.keyboard.press("Enter")
    expect(page.locator('#treatList [aria-pressed="true"]')).to_have_text(
        ["Criticized by", "this court"]
    )
    page.keyboard.press("ArrowLeft")
    expect(page.locator("#popCount")).to_contain_text("Mention 2 of 7")
    expect(page.locator('[data-mention-id="m3"]')).to_have_class(
        re.compile("done")
    )
