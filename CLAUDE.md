# Smart Test Suite — working notes

Read this before changing anything. It encodes decisions and gotchas that cost
real debugging time to find.

## What this is

Point it at any URL. It crawls the site, profiles it with an LLM, plans test
cases, generates test data, writes TypeScript Playwright specs, runs them, and
reports. Ships as one Docker image. **No site-specific code lives in the tool** —
everything site-specific is derived at run time from the crawl.

## The core design principle

**The crawler is the source of truth, not the model.**

The LLM decides *what* to test and *what data* to use. It never decides how to
address the DOM. Concretely:

- Every selector the generator may use was measured during the crawl and proved
  to resolve to exactly one element (`SelectorCandidate.matchCount`). The codegen
  prompt is handed that list and forbidden from inventing anything outside it.
- Generated code is validated *after* generation. Any spec containing
  `page.locator(`, `xpath=`, `waitForTimeout`, `setTimeout(`, or a selector not
  in that page's candidate list is rejected, regenerated once with the violation
  named, then dropped and recorded in a `// @generated-start skipped` block.

If you loosen either of those, you get tests that pass once and rot. Don't.

## Layout and boundaries

```
packages/core     pure logic. NO I/O helpers that print, NO console.* anywhere.
                  crawler/ inventory/ api/ llm/ planner/ generator/ heal/ types/
packages/cli      stage runner. The ONLY package allowed to print.
packages/server   Fastify + SQLite + child-process queue + SSE
packages/web      React dashboard (types are hand-mirrored, see below)
prompts/          six markdown templates, overridable per project
```

`core` must not depend on `server` or `cli`. That is what keeps the CLI usable
standalone and would let another frontend sit on the same engine.

## Hard rules

- **ESM only. Every relative import ends in `.js`** (NodeNext resolution).
  `import { crawl } from '../crawler/index.js'` — even from a `.ts` file.
- **No `console.*` in `packages/core`.** Progress is reported through the
  injected `onLog(level, msg)` callback. The CLI's stdout is streamed to the
  dashboard, which is why printing is required there and forbidden elsewhere.
- **Strict TS with `noUncheckedIndexedAccess`.** Index access yields `T | undefined`.
- `packages/core/src/types/**` are **locked contracts**. Every package
  implements against them. Changing one means updating every consumer.

## Zod input vs output types — read this before touching a schema

`ZodSchema<T>` binds `T` to the schema's **input** type as well as its output.
For any schema using `.default()`, that makes every defaulted field optional in
the parsed result, and it fails at the *call site*, not the schema.

Always write `ZodType<T, ZodTypeDef, unknown>` instead. Both `LlmClient.completeJson`
and the CLI's `readJson` do this deliberately — don't "simplify" them back.

## Pipeline

```
URL → crawl → inventory.json
           → [LLM] profile.json → [LLM] plan.json → [LLM] testdata.json
           → [LLM] tests/*.spec.ts + pages/ + fixtures/ + playwright.config.ts
           → playwright test → reports/
```

Each stage is a separate child process with its own artifact under
`${DATA_DIR}/projects/<id>/`. Stages are independently re-runnable. Stopping
after `plan` is legitimate — `plan.json` is a deliverable on its own.

## Gherkin feature files — reading the plan before codegen

`plan` writes `features/<routeGroup>.feature` alongside `plan.json`, one file
per `routeGroup` (same grouping `generateSpecs` uses for `.spec.ts` files, so
the two line up). This is `generator/gherkin.ts`'s `renderGherkin()` — a pure,
deterministic projection of `TestCase.steps`/`assertions` into Given/When/Then,
**no LLM call**. It exists because nobody reviews thirty cases as parallel
`steps: string[]` / `assertions: string[]` JSON arrays; Given/When/Then is the
format that puts action, outcome, oracle and rationale in one glance, which is
what makes it possible to sanity-check *what the LLM decided to test* before
spending a `generate` call turning it into Playwright. Tags carry the
metadata Gherkin has no field for: `@<id> @<category> @priority-<priority>
@oracle-<oracleTier>` and `@mutating` when set; oracle, rationale, target page
and dataRefs are `#` comments.

These files are rewritten wholesale on every `plan` run — like `visual.json`,
they are advisory, not merged, and hand edits are not preserved. Exposed
read-only through the existing `GET /projects/:id/specs` endpoint (added as a
fourth `SPEC_SOURCES` entry in `packages/server/src/routes/artifacts.ts`),
so the dashboard's Specs tab shows them for free.

## The fixtures contract

Generated specs do:

```ts
import { expect } from '@playwright/test';
import { test, testdata } from '../fixtures/testdata.js';
```

`fixtures/testdata.ts` (from `generator/fixtures.ts`) must export **`test`**
(extended with an `allowWrites` option fixture) and **`testdata`**. Mutating
tests open with `test.skip(!allowWrites, '...')`.

**Prompts 04/05 and `generator/fixtures.ts` must agree.** If you change one,
change the other, then re-verify by compiling a prompt-shaped spec against a
generated fixtures file. Getting this wrong breaks every generated spec at once.

## Regeneration and hand edits

Generated regions are delimited by `// @generated-start <id>` / `// @generated-end <id>`.
`generator/merge.ts` preserves everything outside them. Never emit a spec without
markers — it becomes unmergeable.

## Env config

```bash
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_API_KEY=
LLM_MODEL=gemini-3.5-flash-lite     # default for any stage without an override
LLM_MODEL_PLAN=gemini-3.1-pro       # LLM_MODEL_<STAGE>, stage upper-cased
LLM_MODEL_GENERATE=gemini-3.6-flash
LLM_CONTEXT_BUDGET=600000            # defaults live in types/config.ts, not here
LLM_MAX_OUTPUT_TOKENS=32000          # covers thinking tokens on reasoning models
LLM_TEMPERATURE=0.2
DATA_DIR=/data
PORT=3000
CLI_ENTRY=/app/packages/cli/dist/index.js
MAX_CONCURRENT_RUNS=2
```

**Nothing loads `.env` automatically** — there is no dotenv dependency. Use
`docker run --env-file .env` or `node --env-file=.env`.

Any OpenAI-compatible endpoint works (Google AI Studio, OpenRouter, Groq,
Ollama). The client tolerates fenced and prose-wrapped JSON, so providers that
silently ignore `response_format` are fine — verified.

## Commands

```bash
pnpm install && pnpm build
pnpm --filter @sts/server dev          # :3000
pnpm --filter @sts/web dev             # :5173, proxies /api

DATA_DIR=./data node packages/cli/dist/index.js crawl --project <id>
# stages: crawl profile plan data generate test vision

docker build -t smart-test-suite .
docker run -p 3000:3000 -v "$PWD/data:/data" --env-file .env smart-test-suite
```

## State: verified vs not

**Verified by running it:** crawl against live sites; form extraction (labels,
types, required, min/maxlength, select options, role-based selectors each
matching exactly one element); the deterministic generators; marker merge; the
full API → queue → child process → streamed logs → artifact path; path-traversal
rejection; the fixtures contract compiling; a generated suite executing with the
mutating case correctly skipped by `allowWrites=false`.

All six stages have also run end to end against a **stub** provider returning
hand-authored responses, which exercised the real client, validation, validator,
merge and file writing.

**Not verified:** no *real model* has driven the pipeline, so prompt quality is
unmeasured. **The Docker image has never been built** — no daemon was available
in the environment it was developed in. Treat the Dockerfile as unproven.

## Known gaps / next work

1. **Docker build is unproven.** First real task. Playwright base image is ~2GB.
2. **Prompt quality is unmeasured.** Watch `generate` for
   `rejected (attempt 1/2)` warnings — many means the model isn't respecting the
   selector rules, and the fix is a stronger `LLM_MODEL_GENERATE`, not looser
   validation.
3. **Network capture misses click-triggered endpoints.** The crawler never
   interacts with pages, so an XHR behind a button is invisible. Fixing this
   means driving discovered interactive elements during the crawl.
4. **`packages/web/src/types.ts` is a hand-kept mirror** of the core contracts,
   to keep zod out of the browser bundle. Change a contract, update it manually.
5. **Deferred by scope decision, not oversight:** OWASP/security checks,
   accessibility (axe-core), visual regression. `core` has a `checks/` seam.
6. `heal/` (LLM selector repair) is implemented but has never run.
7. **Derived-oracle checks are still model-written.** Round-trip, double-submit
   and pagination invariants are structural enough to render deterministically
   the way `generator/health.ts` does. Until they are, they carry the model's
   error rate. See `docs/finding-bugs.md` Tier 2.
8. **The interaction sweep is off by default and has never run on demoqa.**
   Every remaining wrong-assertion class traces to predicting post-interaction
   state instead of observing it. This is the switch that fixes it.

## Finding bugs: the four tiers

`docs/finding-bugs.md` is the method this tool implements; read it before
changing anything in `planner/` or `generator/`. The short version:

- **Implicit** — wrong with no spec at all (exceptions, failed requests, mixed
  content, leaked `{{placeholders}}`, duplicate ids). Rendered deterministically
  by `generator/health.ts` on **every** crawled page, no LLM involved.
- **Derived** — wrong because two observations must relate and don't (round-trip,
  back button, double submit, sorting is a permutation). Needs no spec either.
  This is where the valuable model-written tests live.
- **Declared** — only wrong given a fact a human supplied. Marked as such; the
  planner warns when over half a plan rests on assumed rules.
- **Judgement** — an opinion about intent. `TestCase.oracleTier: 'judgement'`
  is routed to `outOfScope` and never generated.

Every `TestCase` must name its `oracle` — the single observable that would prove
it failed. This exists because every confidently-wrong assertion this tool has
shipped had the same shape: the model knew what it *thought* should happen, had
never seen it happen, and asserted it anyway.

**Only assert on same-origin failures.** 47 of demoqa's 49 pages carry console
errors or failed requests and every one comes from a Google ad frame. A battery
that fails on those is an alarm nobody reads.

## Verification you can run

```bash
pnpm build && pnpm verify        # both suites
```

`verify:battery` — three fixture pages, the battery rendered against them,
type-checked under the strict config, then run in a real browser. Asserts the
clean page produces **zero** findings, the dirty page trips all seven seeded
oracles, and the occluded page reports an advert covering a link. The occluded
fixture serves its banner from a *second* server on another port, because the
whole check turns on an origin comparison and a same-origin iframe would
exercise nothing.

`verify:vision` — a stub provider that **inspects the request** rather than just
answering it. Fails unless the images genuinely arrived: correct content-part
shape, `data:` URI, base64 that decodes, real PNG header. That check exists
because the silent failure is nasty — a provider that ignores an unknown content
part returns a fluent review of an image it never received.

Adding a check to `health.ts` means adding a specimen to
`fixtures/oracle-selftest/` — a check nobody has seen fire is a check nobody
should rely on.

Note Playwright's loader transpiles without type-checking, which is why the
compile step is separate: generated code can run happily and still be
uncompilable in the editor where someone actually meets it.

## Running it against demoqa

`docs/demoqa-run-playbook.md` is the procedure: env vars, how to switch the
interaction sweep on, what to watch at each stage and what each signal means.
Afterwards:

```bash
node scripts/summarise-run.mjs --project <id>
```

reads the artifacts and scores the run against `docs/demoqa-benchmark.md` —
first/third-party endpoint split, oracle tier mix, which oracles fired and how
many only fired once menus were opened, and whether a failure is in a
deterministic check or a model-written test. That distinction is the one that
decides what to do about it.

## Layout, screenshots, and the line between them

Two different things, deliberately kept apart:

- **`generator/health.ts` → `scanLayout`.** Asserts on two things, both
  measurements rather than opinions: a first-party control covered by a
  **cross-origin frame** (an advert over a link — `elementFromPoint` is the
  browser's own hit-testing, so the user genuinely cannot click it), and **text
  rendered on top of text**. Overlaps between the site's own boxes, clipped
  text, viewport overflow and sub-8px targets are annotated, not asserted.
  - Text collision compares **glyph rectangles from a `Range`**, not element
    boxes and not `elementFromPoint`. Element boxes are far larger than their
    letters and report collisions between things that visibly do not touch;
    `elementFromPoint` hit-tests boxes, and overflowed text is by definition
    outside its own box — which is exactly how the defect usually happens.
  - **`expectReachableAfterExpanding` re-measures with menus open.** Collapsed
    markup lies: demoqa's sidebar labels only land on the submenu once the group
    is expanded. Controls come from the crawl's observed interactions where
    available, else accessible names, else `aria-expanded`/`<summary>`. The page
    reloads between controls so a finding can name what caused it.
- **`vision/` → the `vision` stage.** Never asserts. Sends screenshots to a
  multimodal model with the crawl's measurements beside them, writes
  `visual.json`. Every observation must declare `measured` (quote the
  measurement), `observed` (plainly visible) or `judgement` (an opinion). The
  artifact carries its own advisory notice so it survives being read out of
  context.

The split is the whole point: if a visual defect can be measured, measure it and
assert on the measurement. If it cannot, report it and let a person decide.
`docs/ad-placement.md` is the standard prompt 07 judges against;
`docs/examples/demoqa-visual.json` is the quality bar for its output.

`LlmClient` messages accept `string | LlmContentPart[]`. Only the vision stage
sends arrays — everything else stays a plain string, which is what providers
without vision support expect.

## Gotchas that already cost time

- `@playwright/test` does **not** list `./cli.js` in its `exports` map.
  `require.resolve('@playwright/test/cli.js')` throws. Resolve
  `package.json` and join the filename.
- The `node_modules` symlink into a generated project needs **three**
  `path.dirname` calls from `@playwright/test/package.json` to reach
  `node_modules` — two lands on the `@playwright` scope dir and silently breaks
  every import.
- **Playwright's npm version must match the Docker base image tag.** Currently
  pinned to `1.56.0` in `core`, `cli`, and both `FROM` lines. Bump all four or none.
- The server writes projects to SQLite **and** to `project.json` in the project
  dir. The CLI reads the file, not the DB. Both create and patch must write it.
- A crawl that captures zero pages **throws** rather than writing an empty
  inventory. Silent success here previously made failed runs look passed.
- `spawnSync` blocks Node's event loop. Any script that serves fixtures *and*
  spawns a browser against them must use async `spawn`, or it deadlocks —
  the browser waits for a response the server cannot send until the browser exits.
- A `data:` URI is the only way to send a screenshot. No provider can fetch a
  path on our disk, and one that ignores an unrecognised content part will
  happily review an image it never received.
- On Windows: run git natively, not through a mounted-folder bridge (`.git/index.lock`
  fails). `gh auth login` fails under Git Bash/MinTTY — use PowerShell or `winpty`.
