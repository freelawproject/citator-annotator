# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Overview

Citator annotator is a static, backend-free site. Annotators record how a
citing court opinion treats a case it cites. `README.md` explains the flow,
the file format and deployment; read it first.

- `build.py` (standard library only) writes `dist/`: `index.html` (the
  annotator: `template.html` + `common.js` + `app.js`), `compare.html` (two
  packages side by side, with adjudication into a third; it never writes
  to the two: `compare_template.html` + `common.js` + `compare.js`), `codebook.html` and `fonts/`. `style.css` is inlined into
  each. It also builds the packages in `packages/`.
- `fetch.py` downloads opinions from the CourtListener API into `source/`.
- `summarize.py` merges returned packages into a CSV.
- `shared.py` holds the constants, data shapes and config loading.
- The page is plain HTML, CSS and JavaScript: no framework, no Node
  toolchain, no CDN.

## Commands

```
uv run build.py [--site-only | --packages ID ... [--force]]
COURTLISTENER_API_TOKEN=... uv run fetch.py [--refresh]
uv run summarize.py returned/ --out summary.csv
uv run pytest                       # PLAYWRIGHT_CHANNEL=chrome to use Chrome
uv run ruff check . && uv run ruff format .
uv run mypy
```

## Rules

- **uv only.** No pip, venv or conda. Imports go at the top of the file.
- **79-character lines** in Python (Ruff). mypy runs in strict mode.
- **The page makes no network requests** and loads nothing from another
  site. Its Content-Security-Policy, written by `build.py`, enforces this.
- **Asset URLs stay relative.** The site is served from a subpath.
- **Never insert file content as HTML.** Opinion HTML goes through
  `safeOpinion()`; everything else is set with `textContent`. The opinion
  allowlists live in `build.py` and are injected into `common.js`.
- **Links out:** only "Open on CourtListener" for the citing and cited
  case. Citation links inside the opinion are removed on purpose.
- **Schema changes:** bump `SCHEMA` in `shared.py` and `common.js` together,
  and `PREFIX` in `app.js` when the browser-stored state changes shape.
- **Treatments:** `treatments.json` is FLP's canonical list with the five
  combined Direct History labels broken into parts ("Reversed by" plus
  "Remanded by"; "Affirmed in part by" plus "Reversed in part by");
  annotators pick each part. It must match the
  frozen copy in `tests/test_treatments.py` and `codebook.json`.
- **Packages are never rewritten by accident.** Keep that guarantee in
  `build.py`, and never change a package after it has been sent.
- **Never commit** `packages.json`, `packages/`, `source/`, `dist/`,
  returned work or anything with an annotator's name.
- **Tests use temporary copies only.** Never point a test at the real
  `packages/` or `source/`.
- **User-facing wording is plain and short, and matches what the site
  does.** The site never writes to a package: in every browser, answers
  (and adjudication choices) are kept in browser storage and leave by a
  download button. The welcome pages, tips and notices all say so; keep
  them in step when behaviour changes.
- Commits use `type(scope): message`. Pull requests fill in the AI
  Disclosure section.

## Deploying

The site is hosted on Netlify. It is built locally with `--site-only` and
`dist/` is uploaded with `npx netlify-cli deploy --prod --dir=dist
--no-build` (see the README). Deploy only when asked. GitHub Actions runs
lint, type checks, tests and CodeQL on pull requests.
