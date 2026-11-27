# british-columbia-city-councils
Collect agendas and minutes from city councils across British Columbia.

## Vancouver daily archive

`.github/workflows/vancouver-council.md` is a GitHub Agentic Workflow. Its
compiled `.lock.yml` runs daily at 16:30 UTC and supports manual dispatch.
The collection window is inclusive: 14 days before through 14 days after
today, using the `America/Vancouver` date.

Playwright opens the official calendar, applies its date filter, and follows
all result pages. It downloads agenda PDFs for meetings in the window and
available minutes for meetings dated today or earlier. Minutes come from the
**Read the minutes** link. Playwright also retrieves the PDFs.

Each meeting has a separate directory because multiple meetings can occur on
one date:

```text
vancouver/YYYY-MM-DD/<meeting-id>/
  agenda.pdf
  agenda.json
  minutes.pdf
  minutes.json
  sources.json
  summary.md
```

The archive lives on the default branch. Each run that adds files commits
them to the `automation/vancouver-council` branch and opens a pull request
into the default branch. While the pull request is open, later runs add
commits to it and restore the archive from it. Unmerged documents are not
downloaded again. If the pull request closes without a merge, its files are
discarded. The collector downloads them again only if the meetings are still
in the 14-day window.

Each successful workflow run creates one issue. A retry updates that run's
issue instead of creating a duplicate. The issue has one table per new agenda
or minutes JSON file and links to the pull request. `scripts/report.mjs` builds
the issue text and escapes council text. Large tables continue in comments on
the same issue. Each split part repeats its heading and table header.

`sources.json` records document URLs, download dates, and SHA-256 checksums.
`schemas/sources.schema.json` defines its structure.
`summary.md` contains the matching issue section for each agenda or minutes
record. Sections from later runs are appended without duplicating existing text.
Existing documents and JSON are immutable. Missing agenda or minutes links are
retried on later days while the meeting remains in the window. If a saved PDF
has no JSON, the JSON is extracted from that file without downloading it again.

The agent follows `.github/skills/extract-council-records/SKILL.md` to extract
JSON arrays. `schemas/agenda.schema.json` and `schemas/minutes.schema.json`
define their structure. Unknown speaker counts and vote details are null.
They are not assumed to be zero or unanimous.
The scripts validate schemas, file pairs, PDF signatures, checksums, and vote
consistency. Before publishing, a separate job checks that only the expected
new JSON files changed. Validation does not prove semantic completeness. The
extraction skill requires a separate source completeness check. GitHub Actions
runs unit and browser tests on pushes and pull requests.

### Enable the workflow

1. Put the workflow, compiled lock file, scripts, schemas, skill, `package.json`,
   `package-lock.json`, and `.github/aw/actions-lock.json` on the default branch.
2. Set the `COPILOT_GITHUB_TOKEN` Actions secret to a token authorized for
   GitHub Copilot. See the [gh-aw engine documentation](https://github.github.com/gh-aw/reference/engines/).
3. In **Settings > Actions > General**, enable **Allow GitHub Actions to
   create and approve pull requests**. Branch rules must allow this
   workflow's GitHub Actions token to push to `automation/vancouver-council`.
   Pull requests that this token opens do not start other workflows.

The collector job runs on a macOS runner because Cloudflare blocks council PDFs
from hosted Linux runners. The other jobs run on Linux and do not contact
vancouver.ca. The collector runs Chromium with a visible window. Cloudflare
blocks headless Chromium, so a visible window is the default; set `HEADLESS=1`
only for offline tests.
Both vancouver.ca hosts set a `cf_clearance` cookie, and Cloudflare blocks
council.vancouver.ca requests that send it. The collector deletes this cookie
before each council page and PDF request.
Cloudflare can still block pages or PDFs. On hosted runners, it has blocked a
PDF a few seconds after it allowed another one. When a page shows the
"Just a moment..." challenge, the collector waits up to 30 seconds for the
browser to pass it and load the page. When a meeting page or PDF returns 403,
the collector waits 10 seconds and tries again, up to three requests in total.
If all three fail, the collector records the documents in the manifest's
`unavailable` list and continues with the next document or meeting. It does
not save a blocked PDF, so the next run requests it again. If the calendar
page is blocked, or a page shows a block without a 403, the run fails and
does not publish an incomplete archive. The collector logs request status and
`cf-ray` IDs, including separate PDF popup and fetch responses with redirect
chains. These diagnostics omit cookies and authorization headers. The
collector does not solve challenges itself or copy browser cookies. It saves
each agenda once and does not refresh revisions or speaker counts.

### Local commands

Use Node.js 22.13 or later:

```bash
npm ci
npx playwright install chromium
npm run collect -- .collection
npm run validate -- .collection
npm test
npm run test:browser
```

On a machine with Chrome installed, set `PLAYWRIGHT_CHANNEL=chrome` to use it.
The collector writes `manifest.json` and source text under `.collection` for
the extraction step. Validation will fail until all pending JSON exists.

The workflow was compiled with gh-aw v1.2.2. After changing its Markdown source,
regenerate and include `.github/workflows/vancouver-council.lock.yml` and
`.github/aw/actions-lock.json` with the change:

```bash
gh extension install github/gh-aw --pin v1.2.2
gh aw compile vancouver-council
```
