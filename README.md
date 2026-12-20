# Citator annotator

A static site where annotators record how a court opinion treats a case it
cites, mention by mention. [Free Law Project](https://free.law/) uses the
answers to check and improve its open source citator for
[CourtListener](https://www.courtlistener.com/).

The site has no backend and makes no network requests. One site serves every
annotator. The work travels as a *package*: a zip file holding one JSON
file per case. A *case* is one citing opinion and one case it cites; a *mention* is
one place where the opinion refers to that cited case.

## How it works

1. **You build** the site and the packages.
2. **You host** the site and send each annotator the link and a package,
   zipped.
3. **The annotator** opens the site on a desktop or laptop and chooses the
   zip file as it arrived, without unzipping it, then enters their name at
   the top of the page. The site only reads the package; answers are kept
   in the browser as they go.
4. **The annotator** clicks "Download results" and sends back the zip it
   gives them, finished or not.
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
named `<opinion_id>-<target_cited_id>.json`. Zip that folder before sending
it: the site opens zip files only.

```
cd packages && zip -r package-1.zip package-1
```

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
is shared with no other site. It is built locally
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
site's address the same once annotators have started: browsers keep
their answers per address.

`.github/workflows/codeql.yml` runs GitHub's CodeQL security scan on the
Python and JavaScript on every pull request and once a week.

All asset links are relative, so the site also works from a subpath.

Never commit `packages.json`, `packages/`, `source/`, returned work or
`summary.csv`. `.gitignore` excludes them. Returned work holds annotators'
names.

## Browser support

The site is built for desktop and laptop computers. It is not built for
phones or tablets.

It behaves the same in Chrome, Edge, Safari and Firefox:

- **The package is only read.** The annotator chooses its zip file, the
  only kind of file the site opens; the site never writes to it.
- **Answers are kept in browser storage** as they are given, so the page can
  be closed and opened again in the same browser.
- **"Download results"** downloads the whole package, with the answers, as
  `<package_id>.zip`. That file is what the annotator sends back.
- Answers that were never downloaded are lost if the annotator clears their
  browsing data, so the site asks them to download often.
- **Two tabs are safe.** A tab takes up the answers (or adjudication
  choices) saved in another tab on the same package, so neither writes an
  older copy over them.
- **Opening a zip that holds answers** combines them with the answers the
  browser holds for that package: the newer answer to each mention is kept.
  If the two sets carry different annotator names, the site asks first.
- **The browser's Back button** returns from the work to the page's start
  screen. A reload comes back to the same screen and the same mention.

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

## Comparing two annotators

"Compare packages" at the top of the site opens `compare.html`. Choose two
copies of the same package, each as the zip file "Download results" gives
(a zipped package folder works too). The page shows the two answers to every
mention side by side and marks each mention:

- **Same**: both answered, and the answers match.
- **Different**: they disagree on which case the mention refers to, the part
  of the opinion (combined opinions only), the treatments, or which court
  applied a treatment; or only one of them answered. A dark outline marks
  what differs. Notes are shown but not compared.
- **Not answered**: both left it blank.

Cases are matched by their id and opinion text; a case found in one package
only, or with a different text, is left out and listed. Tiles at the top
give the counts and the agreement (same ÷ mentions at least one of them
answered); "Show details" breaks the differences down by kind, by annotator
and by case.

Under the opinion sit three cards: the first annotator, the second, and the
final answer. They are cut into the same rows: the case the mention refers
to (when either changed it), the part of the opinion, and one row for each
treatment either of them picked. In the annotators' cards a dark outline
marks what differs; a treatment's row is empty for the annotator who did not
pick it.

Short tips show the adjudicator around the first time a comparison opens;
"Show tips" brings them back.

To adjudicate, work down the "Final answer" card. Each row is one of three
kinds, and looks it:

- **Both agree:** their answer, already in, tagged "both".
- **Choose one:** they gave different answers and one must be taken (the
  case, the part of the opinion, or the court). The two answers are radio
  buttons, each with its annotator's name.
- **Only one picked it:** a treatment as a tick box, empty and greyed. Tick
  it to keep it; left unticked, it is not in the final answer.

A mention counts as adjudicated once every "Choose one" row is answered and
the adjudicator has made at least one choice on it. The card's buttons use
one annotator's answer for everything not yet answered (keys `1`, `2`), or
"Enter my own" (key `0`), which opens the annotator page's own controls
under the cards; the answer given there fills the "Final answer" card's
rows as it is given. An adjudicator's note is optional.

"Download adjudicated package" gives `<package id>-adjudicated.zip`, a third
copy of the package under the adjudicator's name. It is in the usual file
format, so `summarize.py` and the annotator page read it. Each record also
carries `adjudication`: `decision` is `agreed` (both gave the answer),
`adjudicated` (every difference settled), `own` (the adjudicator's own
answer), `undecided` (a difference is still open) or `unanswered` (the last
two are left blank); `choices` lists each difference settled, what was taken
and from whom; `note` is the adjudicator's. The record's own `note` holds
the annotators' notes (both, each under its name, when they differ).
Re-saving the adjudicated
package in the annotator drops `adjudication`.

The page never changes the two packages. The browser keeps a copy of the two
packages last chosen, the adjudicator's name and choices, and the mention on
show, so opening the page again comes back to the same place. The copy is as
the packages were when chosen: choose a package again to read it afresh.
"Forget these packages" on the start page removes the copies. A choice is
dropped if either annotator's answer to that mention has changed since.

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

To change the format, bump `SCHEMA` in `shared.py` and `common.js` together.

## Changing the site

| To change | Edit |
|---|---|
| Welcome page wording | `template.html` |
| Tips | `TIPS` in `app.js` (annotator) and in `compare.js` (compare page) |
| Compare page | `compare_template.html`, `compare.js` |
| Code both pages share | `common.js` |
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
- The name and answers sit in the browser's storage, where other people
  using the same computer account can see them. The compare page keeps the
  two packages it was given, and the adjudicator's choices, in the same way.

## License

Code: BSD 2-Clause (`LICENSE`). Fonts in `fonts/` (Inter, Cooper Hewitt):
SIL Open Font License 1.1; see the license files there.
