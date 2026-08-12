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
                                                          │
                          ┌───────────────────────────────┘
                          ▼
                   [LLM] TestDataSet ─→ [LLM] spec files ─→ playwright test ─→ report
                                                     ▲
                                      [LLM] heal a broken selector (opt-in)
```

Each stage is a separate child process, resumable, with its own artifact on
disk. You can stop after `plan`, read `plan.json`, and never generate a line of
code — the plan is a deliverable in its own right.

| Stage | Reads | Writes | LLM |
|---|---|---|---|
| `crawl` | `project.json` | `inventory.json` | no |
| `profile` | inventory | `profile.json` | yes |
| `plan` | inventory + profile | `plan.json` | yes |
| `data` | inventory + plan | `testdata.json` | yes |
| `generate` | all of the above | `tests/`, `pages/`, `fixtures/`, `playwright.config.ts` | yes |
| `test` | generated project | `reports/` | no |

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
LLM_BASE_URL=https://openrouter.ai/api/v1   # or Groq, OpenAI, Ollama, any OpenAI-compatible endpoint
LLM_API_KEY=...
LLM_MODEL=anthropic/claude-sonnet-4.5
LLM_CONTEXT_BUDGET=100000                   # inventory is chunked across calls above this
DATA_DIR=/data
PORT=3000
MAX_CONCURRENT_RUNS=2
```

The six prompts live in `prompts/` as plain markdown. Drop a file with the same
name into `data/projects/<id>/prompts/` to override one for a single project.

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

## Layout

```
packages/core     pure logic, no I/O and no console — crawler, LLM client,
                  planner, generator, heal, and the Zod contracts everything
                  else implements against
packages/cli      stage runner; the only package allowed to print
packages/server   Fastify + SQLite + child-process queue + SSE
packages/web      React dashboard
prompts/          the six LLM prompt templates
```

`core` has no dependency on `server` or `cli`, which is what keeps the CLI
usable standalone and would let a different frontend sit on the same engine.

## What's verified, and what isn't

Being straight about this rather than implying more than was tested.

**Verified end to end:** crawl against a live site (pages, depths, link and SPA
route discovery, form extraction with labels/types/validation constraints/select
options, role-based selectors measured to match exactly one element, `mutating`
correctly set on POST forms); the deterministic generators (page objects,
fixtures, `playwright.config.ts`); marker-based merge preserving hand edits; the
server API including project creation, the run queue spawning the CLI as a child
process, level-tagged log capture, artifact serving, and path-traversal
rejection.

**The fixtures contract is verified by compilation:** a spec written to prompt
04's exact skeleton typechecks against a generated `fixtures/testdata.ts` under
`strict` + `noUncheckedIndexedAccess` — `test`, `testdata` and the `allowWrites`
fixture all line up, and `testdata.contactForm.valid[0].values.name` resolves
without a non-null assertion. That suite then **executed** against a live site:
the read-only test passed and the mutating test skipped itself because
`allowWrites` was false, which is the write-gate working at run time rather than
just on paper.

**All six stages have run end to end against a stub provider.** A local
OpenAI-compatible server returned hand-authored responses, so the real HTTP
client, prompt rendering, JSON extraction, Zod validation, chunking, spec
validator, marker merge and file writing all executed. Result: 4 cases planned,
4 spec files generated, suite runs 3 passed / 1 skipped — the skip being the
mutating case correctly gated by `allowWrites=false`. The validator was
confirmed doing its job: it rejected a spec using an unlisted selector, retried
once, then dropped and recorded the case.

**Not yet verified:** no *real model* has driven the pipeline, so prompt quality
— whether a given model actually respects the selector and marker rules — is
unmeasured. The Docker image has not been built (no daemon was available in the
environment it was developed in).

**Known limitations:** network capture only records requests the browser makes
during navigation, so endpoints behind a button click are missed — the crawler
does not interact with pages. Accessibility checks, visual regression, and
security/OWASP scanning are deliberately out of scope for v1; `core` has a
`checks/` seam where they'd go.

"Works on any website" means it produces a reviewable first draft on any
website, not a production suite with no human in the loop. The review loop is a
designed feature, not a gap.
