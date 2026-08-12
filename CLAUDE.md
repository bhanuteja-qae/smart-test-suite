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
LLM_CONTEXT_BUDGET=100000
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
# stages: crawl profile plan data generate test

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
- On Windows: run git natively, not through a mounted-folder bridge (`.git/index.lock`
  fails). `gh auth login` fails under Git Bash/MinTTY — use PowerShell or `winpty`.
