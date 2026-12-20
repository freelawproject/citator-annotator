"""Shared fixtures: a throwaway copy of the project, built, and served.

Nothing here touches the real packages/, source/ or dist/ folders.
"""

import functools
import os
import shutil
import threading
from collections.abc import Iterator
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import Page

import build

PROJECT = Path(__file__).parent.parent
FIXTURES = Path(__file__).parent / "fixtures"
SITE_FILES = [
    "template.html",
    "app.js",
    "common.js",
    "compare_template.html",
    "compare.js",
    "style.css",
    "codebook_template.html",
    "codebook.json",
    "treatments.json",
]


def make_project(root: Path) -> Path:
    """Copy what a build needs into `root`, with the fixture sources."""
    for name in SITE_FILES:
        shutil.copy(PROJECT / name, root / name)
    shutil.copytree(PROJECT / "fonts", root / "fonts")
    shutil.copytree(FIXTURES / "source", root / "source")
    shutil.copy(FIXTURES / "packages.json", root / "packages.json")
    return root


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return make_project(tmp_path)


@pytest.fixture(scope="session")
def built(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A project with dist/ and packages/test-pack/ built."""
    root = make_project(tmp_path_factory.mktemp("built"))
    assert build.main([], root=root) == 0
    return root


@pytest.fixture
def package(built: Path, tmp_path: Path) -> Path:
    """A fresh, blank copy of the built package for one test to answer."""
    folder = tmp_path / "test-pack"
    shutil.copytree(built / "packages" / "test-pack", folder)
    return folder


@pytest.fixture(scope="session")
def site_url(
    built: Path, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[str]:
    """The built site, served over HTTP from a /citator-annotator/
    subpath, as it is when hosted."""
    www = tmp_path_factory.mktemp("www")
    shutil.copytree(built / "dist", www / "citator-annotator")
    handler = functools.partial(SimpleHTTPRequestHandler, directory=str(www))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://localhost:{server.server_port}/citator-annotator/"
    server.shutdown()


@pytest.fixture(scope="session")
def browser_type_launch_args(
    browser_type_launch_args: dict[str, Any],
) -> dict[str, Any]:
    """PLAYWRIGHT_CHANNEL=chrome uses the installed Chrome, so local runs
    need no browser download. CI installs Playwright's Chromium."""
    channel = os.environ.get("PLAYWRIGHT_CHANNEL")
    return {
        **browser_type_launch_args,
        **({"channel": channel} if channel else {}),
    }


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
