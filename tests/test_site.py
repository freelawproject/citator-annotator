"""The built site, driven in a real browser.

Chromium cannot be handed a real folder by a test (the folder chooser is a
system dialog), so folder saving is exercised with a folder in the
browser's private file system, which has the same interface. The
no-folder path uses the real file chooser with a real folder on disk.
"""

import json
import re
import zipfile
from collections.abc import Iterator
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

FIRST = "725046-436234.json"
SECOND = "725046-535689.json"

OPEN_FOLDER = """async ([name, files]) => {
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(name, { recursive: true }); } catch {}
  const dir = await root.getDirectoryHandle(name, { create: true });
  for (const [file, text] of Object.entries(files)) {
    const out = await (await dir.getFileHandle(file, { create: true })).createWritable();
    await out.write(text);
    await out.close();
  }
  document.getElementById("homeName").value = "Test Annotator";
  return useFolder(dir);
}"""
READ_FILE = """async ([name, file]) => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(name);
  return (await (await dir.getFileHandle(file)).getFile()).text();
}"""


REOPEN_FOLDER = """async (name) => {
  const root = await navigator.storage.getDirectory();
  document.getElementById("homeName").value = "Test Annotator";
  return useFolder(await root.getDirectoryHandle(name));
}"""
BLOCK_SAVING = """() => {
  folder = { name: folder.name, queryPermission: async () => "denied" };
}"""


@pytest.fixture
def errors(page: Page) -> Iterator[list[str]]:
    """Fail the test if the page logs an error or throws."""
    seen: list[str] = []
    page.on("pageerror", lambda err: seen.append(str(err)))
    page.on(
        "console",
        lambda msg: seen.append(msg.text) if msg.type == "error" else None,
    )
    yield seen
    assert seen == []


def start(page: Page, site_url: str) -> None:
    page.goto(site_url)
    page.evaluate("ready")


def open_in_folder(page: Page, package: Path) -> None:
    files = {p.name: p.read_text("utf-8") for p in package.glob("*.json")}
    assert page.evaluate(OPEN_FOLDER, ["test-pack", files]) is True
    page.locator("#tipSkip").click()


def open_by_choosing(page: Page, package: Path) -> None:
    page.fill("#homeName", "Test Annotator")
    with page.expect_file_chooser() as chooser:
        page.click("#homeOpen")
    chooser.value.set_files(str(package))
    expect(page.locator("#tip")).to_be_visible()
    page.locator("#tipSkip").click()


def saved_file(page: Page, name: str) -> dict[str, object]:
    text = page.evaluate(READ_FILE, ["test-pack", name])
    loaded: dict[str, object] = json.loads(text)
    return loaded


def option(page: Page, label: str) -> None:
    page.locator("#treatList").get_by_role(
        "button", name=label, exact=True
    ).click()


def no_folder_saving(page: Page) -> None:
    """Make the browser behave like Firefox or Safari."""
    page.add_init_script("window.showDirectoryPicker = undefined")


def test_welcome_page_and_code_book(
    page: Page, site_url: str, errors: list[str]
) -> None:
    start(page, site_url)
    expect(page.locator("#homeTitle")).to_have_text("Welcome")
    expect(page.locator("main")).to_be_hidden()
    expect(page.locator("#codebookLink")).to_be_hidden()
    assert page.evaluate("document.fonts.check('14px Inter')")
    assert "desktop or laptop" in page.locator(".home-notes").inner_text()

    page.click("#homeOpen")
    expect(page.locator("#homeError")).to_have_text(
        "Please enter your name first."
    )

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


def test_an_answer_that_missed_the_folder_comes_back(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_in_folder(page, package)
    page.evaluate(BLOCK_SAVING)
    option(page, "Distinguished by")
    expect(page.locator("#noticeMsg")).to_contain_text("were not saved")
    assert saved_file(page, FIRST)["records"] == []

    # the tab is closed and the folder opened again
    start(page, site_url)
    assert page.evaluate(REOPEN_FOLDER, "test-pack") is True
    expect(page.locator("#noticeMsg")).to_contain_text(
        "1 answer from your last visit had not reached your folder"
    )
    expect(page.locator("#progressText")).to_have_text("1 of 11 mentions done")
    expect(page.locator("#saveStatus")).to_contain_text("Last saved")
    records = saved_file(page, FIRST)["records"]
    assert isinstance(records, list)
    assert records[0]["treatments"] == [
        {"label": "Distinguished by", "class": "applied"}
    ]

    # once in the folder, the answer is not treated as missing again
    start(page, site_url)
    assert page.evaluate(REOPEN_FOLDER, "test-pack") is True
    expect(page.locator("#noticeMsg")).to_contain_text(
        "Welcome back. 1 answered"
    )


def test_a_combined_opinion_asks_which_part_a_mention_is_in(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    for path in package.glob("*.json"):
        case = json.loads(path.read_text("utf-8"))
        case["case"]["citing"]["opinion_type"] = "Combined opinion"
        case["case"]["citing"]["opinion_part"] = None
        path.write_text(json.dumps(case), "utf-8")
    start(page, site_url)
    open_in_folder(page, package)
    expect(page.locator("#opType")).to_have_text("Combined opinion")
    expect(page.locator("#opinionPart")).to_have_value("majority")

    page.select_option("#opinionPart", "dissent")
    option(page, "Distinguished by")
    expect(page.locator("#saveStatus")).to_contain_text("Last saved")
    records = saved_file(page, FIRST)["records"]
    assert isinstance(records, list)
    assert records[0]["opinion_part"] == "dissent"
    assert records[1]["opinion_part"] == "majority"
    assert "Dissent · Distinguished by" in page.locator("main").inner_text()


def test_folder_saving(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    start(page, site_url)
    open_in_folder(page, package)
    expect(page.locator("#progressText")).to_have_text("0 of 11 mentions done")
    expect(page.locator("#saveStatus")).to_have_text("Nothing saved yet")
    expect(page.locator("#annotator")).to_have_text("Test Annotator")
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
    expect(page.locator("#saveStatus")).to_contain_text("Last saved")

    first = saved_file(page, FIRST)
    assert first["annotator"] == "Test Annotator" and first["built_at"]
    records = first["records"]
    assert isinstance(records, list) and len(records) == 7
    assert records[0]["treatments"] == [
        {"label": "Distinguished by", "class": "applied"},
        {"label": "Overruled by", "class": "recognized"},
    ]
    assert records[0]["opinion_part"] == "majority"
    assert saved_file(page, SECOND)["saved_at"] is None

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
    expect(page.locator("#dirtyCount")).to_be_hidden()
    second = saved_file(page, SECOND)["records"]
    assert (
        isinstance(second, list)
        and second[0]["treatments"][0]["label"] == "Cited by"
    )
    retagged = saved_file(page, FIRST)["records"]
    assert (
        isinstance(retagged, list) and retagged[1]["resolved_cited_id"] is None
    )

    # a changed name is written into every answered file
    page.click("#brand")
    page.click("#homeNameChange")
    page.fill("#homeName", "New Name")
    page.click("#homeNameSave")
    page.click("#homeContinue")
    expect(page.locator("#annotator")).to_have_text("New Name")
    expect(page.locator("#dirtyCount")).to_be_hidden()
    assert saved_file(page, FIRST)["annotator"] == "New Name"
    assert saved_file(page, SECOND)["annotator"] == "New Name"

    # a return visit comes straight back to the folder and its answers
    page.reload()
    page.evaluate("ready")
    expect(page.locator("#progressText")).to_have_text("3 of 11 mentions done")
    expect(page.locator("#caseCount")).to_have_text("Case 2 of 2")
    expect(page.locator("#annotator")).to_have_text("New Name")


def test_download_mode(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    no_folder_saving(page)
    start(page, site_url)
    assert "doesn't support saving" in page.locator(".home-steps").inner_text()
    open_by_choosing(page, package)
    expect(page.locator("#noticeMsg")).to_contain_text("kept in the browser")
    expect(page.locator("#exportLabel")).to_have_text("Download results")

    option(page, "Limited by")
    expect(page.locator("#saveStatus")).to_have_text(
        "1 answer not yet downloaded"
    )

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
    expect(page.locator("#popCount")).to_contain_text("Mention 2 of 7")


def test_opinion_has_no_links_out(
    page: Page, site_url: str, package: Path, errors: list[str]
) -> None:
    no_folder_saving(page)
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

    no_folder_saving(page)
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
    no_folder_saving(page)
    start(page, site_url)
    page.fill("#homeName", "Test Annotator")
    with page.expect_file_chooser() as chooser:
        page.click("#homeOpen")
    chooser.value.set_files(str(package))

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
