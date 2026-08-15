# Smart Test Suite

Point it at a URL. It crawls the site, works out what's worth testing, writes a
TypeScript Playwright suite, runs it, and shows you the report.

Ships as one Docker image. No per-site code lives in the tool — everything
site-specific is derived at run time from the crawl.

```bash
docker build -t smart-test-suite .
docker run -p 3000:3000 -v "$PWD/data:/data" \
  -e LLM_API_KEY=sk-... \
  smart-test-suite
# open http://localhost:3000
```

---

## Why it's built this way

Most "AI writes your tests" tools ask a model to look at a page and improvise.
That produces tests that pass once and rot immediately, because the model
invents selectors that never existed and hardcodes waits to paper over races.

This does the opposite. The crawler is the source of truth:

- Every selector the generator is allowed to use was **measured during the crawl**
  and proved to resolve to exactly one element. The codegen prompt receives that
  candidate list and is forbidden from inventing anything outside it.
- Generated code is **validated after generation**. Any spec containing
  `page.locator(`, `xpath=`, `waitForTimeout`, or an unlisted selector is
  rejected, regenerated once with the violation named, and dropped if it fails
  again — recorded in a `skipped` block rather than silently omitted.
- The LLM decides *what* to test and *what data to use*. It does not decide
  *how to address the DOM*. That split is the whole design.

Selector priority is `getByRole` → `getByLabel` → `getByTestId` → `getByText`.
CSS and XPath never reach generated code.

## Pipeline

```
URL ─→ crawl ─→ SiteInventory ─→ [LLM] SiteProfile ─→ [LLM] TestPlan
                    │                                     │
                    │             ┌───────────────────────┘
                    │             ▼
                    │      [LLM] TestDataSet ─→ [LLM] spec files ─→ playwright test ─→ report
                    │                                        ▲
                    │                         [LLM] heal a broken selector (opt-in)
                    ▼
             [LLM] vision review of screenshots ─→ visual.json (advisory, never fails a build)
```

Each stage is a separate child process, resumable, with its own artifact on
disk. You can stop after `plan`, read `plan.json`, and never generate a line of
code — the plan is a deliverable in its own right.

| Stage | Reads | Writes | LLM |
|---|---|---|---|
| `crawl` | `project.json` | `inventory.json` | no |
| `profile` | inventory | `profile.json` | yes |
| `plan` | inventory + profile | `plan.json`, `features/*.feature` | yes |
| `data` | inventory + plan | `testdata.json` | yes |
| `generate` | all of the above | `tests/`, `pages/`, `fixtures/`, `playwright.config.ts` | yes |
| `test` | generated project | `reports/` | no |
| `vision` | crawl screenshots | `visual.json` | yes (advisory only) |

`plan` also renders each `TestCase` as Gherkin — deterministic, no LLM call —
so what the model decided to test is reviewable as Given/When/Then before
spending a `generate` call turning it into Playwright.

## Regeneration doesn't clobber your edits

Generated regions are delimited:

```ts
// @generated-start login-happy-path
test('signs in with valid credentials', async ({ page }) => { ... });
// @generated-end login-happy-path
```

Anything outside those markers survives regeneration. Edit specs in your own
IDE at `data/projects/<id>/tests/` — the dashboard shows them read-only on
purpose, because your editor is better than a textarea in a browser.

## Finding bugs without an LLM guessing at them

Every generated spec carries a deterministic health check that runs against
**every crawled page**, no model involved: console errors, failed requests,
broken images, duplicate DOM ids, leaked `{{template}}` placeholders, an
advertisement covering a link, and text rendered on top of other text. These
are measured, not inferred — the text-collision check compares actual glyph
rectangles from a DOM `Range`, not element boxes, because element boxes are
almost always larger than their letters and report collisions that are not
visually real.

A second pass re-measures every page with its disclosure menus **open**,
because collapsed markup hides real defects — a sidebar label that fits its
box while collapsed can overflow onto the row below the moment its group
expands, and the collapsed page shows no sign of it.

Findings split into what's asserted and what's only reported: an ad blocking
a link fails the build, because the user genuinely cannot click it. A
`position: fixed` cookie banner temporarily covering something mid-scroll is
reported instead — dismissible in one click, so it is usually a decision, not
a defect, and asserting on it would red-flag every consent-banner site the
tool ever meets.

This whole layer is covered by its own self-test, independent of any live
site or LLM — see [Local development](#local-development). `docs/finding-bugs.md`
is the fuller method (four tiers of bugs, from "wrong with no spec at all" to
"an opinion about intent that gets routed out of scope").

## Safety defaults

- **Nothing is submitted** unless `allowWrites` is on. Mutating specs are still
  generated, but open with `test.skip(!allowWrites, ...)`.
- `robots.txt` respected, same-origin only, depth 3, 100 pages, 1 req/s — all
  overridable per project.
- API request/response bodies are persisted **shape-only**: every scalar is
  replaced with its type name, so no real payload data is written to disk.
- Project ids are `^[a-z0-9-]+$` and every path is resolved inside the project
  directory, so a crafted id can't escape the volume.
- MFA is not supported. Use `storageState`: log in once in a headed browser and
  hand the tool the saved session.

## Configuration

```bash
LLM_BASE_URL=https://openrouter.ai/api/v1   # or Groq, OpenAI, Google AI Studio, Ollama — any OpenAI-compatible endpoint
LLM_API_KEY=...
LLM_MODEL=anthropic/claude-sonnet-4.5       # default for any stage without its own override
LLM_MODEL_PLAN=...                          # LLM_MODEL_<STAGE>, stage upper-cased — profile, plan,
LLM_MODEL_GENERATE=...                      # data, generate and vision can each pin a different model
LLM_CONTEXT_BUDGET=100000                   # inventory is chunked across calls above this
DATA_DIR=/data
PORT=3000
MAX_CONCURRENT_RUNS=2
```

Nothing loads `.env` automatically — pass `--env-file .env` to `docker run` or
`node --env-file=.env`.

The seven prompts live in `prompts/` as plain markdown. Drop a file with the
same name into `data/projects/<id>/prompts/` to override one for a single
project.

## Local development

```bash
pnpm install
pnpm build
pnpm --filter @sts/server dev     # :3000
pnpm --filter @sts/web dev        # :5173, proxies /api
```

CLI directly, without the server:

```bash
DATA_DIR=./data node packages/cli/dist/index.js crawl --project my-site
```

The health-check layer has its own self-test — four fixture pages, rendered
and run in a real browser, no network or LLM involved:

```bash
pnpm verify          # verify:battery + verify:vision
pnpm verify:battery   # the clean page produces zero findings, the dirty page
                      # trips every seeded oracle, the occluded page catches
                      # a same-origin-vs-cross-origin ad placement
pnpm verify:vision    # a stub provider that inspects the request shape,
                      # not just the response — catches a screenshot that
                      # silently never arrived
```

## Layout

```
packages/core     pure logic, no I/O and no console — crawler, LLM client,
                  planner, generator, heal, and the Zod contracts everything
                  else implements against
packages/cli      stage runner; the only package allowed to print
packages/server   Fastify + SQLite + child-process queue + SSE
packages/web      React dashboard
prompts/          the seven LLM prompt templates
```

`core` has no dependency on `server` or `cli`, which is what keeps the CLI
usable standalone and would let a different frontend sit on the same engine.

## What's verified, and what isn't

Being straight about this rather than implying more than was tested.

**The Docker image is built, run, and has driven real pipelines against real
models.** It's been pointed at several live, unmodified sites — a banking demo
(parasoft.com/parabank), a widget playground (demoqa.com), a university
homepage (umbc.edu, 100 pages deep) — end to end through crawl, profile, plan,
data, generate, and test, against a real LLM. On the university run it found
three genuine, independently-verified defects from a URL alone: two dead links
(HTTP 404) and a 25.7 MB TIFF served as if it were a renderable image (no
browser decodes TIFF, so every visitor downloaded 25.7 MB and saw nothing).

**Also verified end to end:** crawl against a live site (pages, depths, link
and SPA route discovery, form extraction with labels/types/validation
constraints/select options, role-based selectors measured to match exactly one
element, `mutating` correctly set on POST forms); the deterministic generators
(page objects, fixtures, `playwright.config.ts`, the health-check battery);
marker-based merge preserving hand edits; the server API including project
creation, the run queue spawning the CLI as a child process, level-tagged log
capture, artifact serving, and path-traversal rejection.

**The fixtures contract is verified by compilation:** a spec written to prompt
04's exact skeleton typechecks against a generated `fixtures/testdata.ts` under
`strict` + `noUncheckedIndexedAccess` — `test`, `testdata` and the `allowWrites`
fixture all line up, and `testdata.contactForm.valid[0].values.name` resolves
without a non-null assertion. That suite then **executed** against a live site:
the read-only test passed and the mutating test skipped itself because
`allowWrites` was false, which is the write-gate working at run time rather than
just on paper.

**The health-check layer carries its own gate**, independent of any live site:
`pnpm verify` renders the battery against fixture pages seeded with known
defects and runs it in a real browser — a clean page must produce zero
findings (false positives are the half that matters most), a dirty page must
trip every oracle it seeds, and an occlusion fixture proves the ad-placement
check keys on cross-origin, not same-origin.

**Known limitations, current as of the last real run:** the interaction
sweep — driving discovered buttons/links during the crawl rather than only
navigating — defaults off, so an XHR behind a click is invisible and the
inventory undercounts what a real user could reach. Selector healing
(`heal/`) is implemented but has never executed against a real broken
selector. Prompt quality beyond what these runs exercised is still
unmeasured. Accessibility checks, visual regression assertions, and
security/OWASP scanning are deliberately out of scope for v1; `core` has a
`checks/` seam where they'd go.

"Works on any website" means it produces a reviewable first draft on any
website, not a production suite with no human in the loop. The review loop is a
designed feature, not a gap.
