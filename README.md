# Citator annotator

A static site where annotators record how a court opinion treats a case it
cites, mention by mention. [Free Law Project](https://free.law/) uses the
answers to check and improve its open source citator for
[CourtListener](https://www.courtlistener.com/).

The site has no backend and makes no network requests. One site serves every
annotator. The work travels as a *package*: a folder with one JSON file per
case. A *case* is one citing opinion and one case it cites; a *mention* is
one place where the opinion refers to that cited case.

## How it works

1. **You build** the site and the packages.
2. **You host** the site and send each annotator the link and a package
   (zipped).
3. **The annotator** opens the site on a desktop or laptop, enters their
   name and opens the package folder. Chrome and Edge save answers into the
   folder's files; Safari and Firefox keep them in the browser.
4. **The annotator** sends back the folder (Chrome, Edge) or the zip that
   "Download results" gives them (Safari, Firefox), finished or not.
5. **You** run `summarize.py` on what came back.

## Requirements

- [uv](https://docs.astral.sh/uv/). It installs Python 3.13 and the tools.
- A CourtListener API token, to download opinions. It is on your
  CourtListener profile page, under "API".

## Quick start

```
cp packages.example.json packages.json        # then list your cases
COURTLISTENER_API_TOKEN=... uv run fetch.py   # opinions and case details -> source/
uv run build.py                               # the site -> dist/, packages -> packages/
open dist/index.html
```

## Packages

`packages.json` lists the packages and the cases in each:

```json
{
  "title": "Citator annotator",
  "packages": [
    {"package_id": "package-1",
     "cases": [{"opinion_id": 725046, "target_cited_id": 436234}]}
  ]
}
```

- `opinion_id` is the citing opinion's CourtListener opinion id.
- `target_cited_id` is the cited case: the `data-id` on that case's citation
  spans in the opinion's `html_with_citations`.
- To measure agreement, give the same package to two annotators.

`build.py` writes `packages/<package_id>/` with one blank file per case,
named `<opinion_id>-<target_cited_id>.json`.

- **A package folder that exists is never rewritten.** A plain
  `uv run build.py` rebuilds the site and creates only new packages.
- `uv run build.py --packages package-1` rewrites a named package. It is
  skipped if it holds answers, unless `--force` is added.
- **Do not change a package after sending it.** Answers are matched to the
  opinion text by a hash; answers given on a different text are dropped
  when the package is opened. Make a new package instead.
- `fetch.py` keeps the sources it already has, for the same reason.
  `--refresh` downloads them again.

## Deploying

The site is hosted on Netlify, at its own address, so its browser storage
and folder permissions are shared with no other site. It is built locally
and the `dist/` folder is uploaded as it is; Netlify's own git builds are
not used. Pull requests are checked by GitHub Actions.

```
# once per machine: sign in and link this folder to the Netlify site
npx netlify-cli login
npx netlify-cli link

# publish
uv run build.py --site-only
npx netlify-cli deploy --prod --dir=dist --no-build
```

Dropping `--prod` uploads a preview at its own address without replacing
the live site. The link is stored in `.netlify/` (ignored by git). Keep the
site's address the same once annotators have started: Safari and Firefox
keep their answers per address.

`.github/workflows/codeql.yml` runs GitHub's CodeQL security scan on the
Python and JavaScript on every pull request and once a week.

The site needs HTTPS for folder saving; Netlify provides it. All asset
links are relative, so it also works from a subpath.

Never commit `packages.json`, `packages/`, `source/`, returned work or
`summary.csv`. `.gitignore` excludes them. Returned work holds annotators'
names.

## Browser support

The site is built for desktop and laptop computers. It is not built for
phones or tablets.

| Browser | Opens the package | Answers are kept | Sent back as |
|---|---|---|---|
| Chrome, Edge | folder | in the folder's files | the folder |
| Safari, Firefox | folder (read only) | in browser storage | `<package_id>.zip` |

- **Chrome and Edge** write each answer into its case file about half a
  second later. On a return visit the site reopens the folder, asking for
  permission again if the browser requires it. The folder is the record.
  The browser also keeps a copy, used only to bring back answers that
  never reached the folder (a failed save, or a tab closed too soon); they
  are written to the folder the next time it is opened.
- **Safari and Firefox** cannot save into a folder. "Download results"
  downloads the whole package, with the answers, as one zip. Answers that
  were never downloaded are lost if the annotator clears their browsing
  data. Ask annotators to use Chrome or Edge.

## Collecting results

Put each annotator's return in its own folder (unzip zips first), then:

```
uv run summarize.py returned/ --out summary.csv
```

It prints mentions done of total for each returned folder and writes one CSV
row per mention of every answered case file. An annotator's name is read
from the files that carry it; a case they never opened has none. Two
annotators on the same package return files with the same names, so keep
their folders apart. If a folder holds a case twice (say, a "… (1).json"
copy), the newest save counts and the older file is listed as ignored.

`folder` is the file's folder below the path given, such as
`alice/package-1`, so two returns of one package stay apart in the CSV.

CSV columns: the record fields below, plus `package_id`, `annotator`,
`folder`, `file`, `saved_at`, and `applied_treatments` /
`recognized_treatments` (each joined with "; ") in place of `treatments`.

## Case file format

One format, `flp-citator-annotation/4`, blank or answered. Top-level fields:
`schema`, `package_id`, `position`, `title`, `built_at`, `annotator`,
`saved_at`, `treatments`, `case` and `records`. `case` holds both cases'
details, the cleaned opinion HTML, the mentions and the other cases the
opinion cites.

`records` is empty in a blank file. Once saved it has one entry per mention:

| Field | Meaning |
|---|---|
| `case_id`, `mention_id`, `mention_index` | Which mention |
| `citing_opinion_id`, `citing_cluster_id` | The citing opinion and its cluster |
| `mention_text`, `char_start`, `char_end` | The mention's text and its offsets in the opinion's plain text (tags removed, whitespace collapsed; `case.plain_sha256` is that text's hash) |
| `html_sha256` | Hash of the cleaned opinion HTML the answer was given on |
| `tagged_cited_id` | The case the mention was tagged to |
| `opinion_part` | `majority`, `concurrence` or `dissent`: the part of the decision the mention sits in. Taken from the opinion's type; chosen by the annotator when the opinion is a combined one or its type is unknown |
| `resolution` | `as_tagged`, `other_authority`, `not_listed` or `not_a_citation` |
| `resolved_cited_id` | The case the mention refers to: the tagged case, the corrected one, or null for `not_listed` and `not_a_citation` |
| `corrected_text` | Free text naming the case, for `not_listed` |
| `treatments` | List of `{"label", "class"}`; `class` is `applied` (this court) or `recognized` (another court). Empty when the mention was retagged |
| `note`, `updated_at` | The note and last edit time (`updated_at` is null if untouched) |

To change the format, bump `SCHEMA` in `shared.py` and `app.js` together.

## Changing the site

| To change | Edit |
|---|---|
| Welcome page wording | `template.html` |
| Tips | `TIPS` in `app.js` |
| Treatments | `treatments.json`, and its entry in `codebook.json` |
| Code book prose | `codebook_template.html` |
| Colors and type | `style.css` (CourtListener's design tokens) |

- Each package carries its own copy of the treatment list, so a change
  reaches only packages built afterwards. The list is FLP's canonical
  treatment list with the five combined Direct History labels broken into
  parts: "Reversed and remanded by" is "Reversed by" plus "Remanded by", and
  "Affirmed in part; Reversed in part by" is "Affirmed in part by" plus
  "Reversed in part by". Annotators pick each part.
  `tests/test_treatments.py` holds a frozen copy.
- The build fails if `codebook.json` and `treatments.json` list different
  treatments.
- Opinion HTML is cleaned to an allowlist by `build.py`, and again by the
  page each time a case is shown. The lists live in `build.py` and are
  injected into the page, so the two cannot disagree.

## Development

```
uv run pytest                          # script tests and browser tests
uv run ruff check . && uv run ruff format --check .
uv run mypy
```

The browser tests need a Chromium: `uv run playwright install chromium`, or
use an installed Chrome with `PLAYWRIGHT_CHANNEL=chrome uv run pytest`.
Tests build into temporary folders and never touch `packages/`, `source/`
or `dist/`.

## Privacy

- The site sends nothing anywhere. Answers stay on the annotator's computer
  until they send them back.
- Every answered case file, and `summary.csv`, holds the annotator's name.
  Keep returned work out of the repository, and remove names before the data
  is used in a dataset.
- In Safari and Firefox, the name and answers sit in that browser's storage,
  where other people using the same computer account can see them.

## License

Code: BSD 2-Clause (`LICENSE`). Fonts in `fonts/` (Inter, Cooper Hewitt):
SIL Open Font License 1.1; see the license files there.
