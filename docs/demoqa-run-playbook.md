# The demoqa run — playbook

Everything built in v0.3 is verified against fixtures and stubs. Almost none of
it has met the live site with a real model. **One run closes most of that gap at
once**: the health battery, ad occlusion, the expanded-menu layout pass, oracle
tiering, the relaxed token budgets and first-party endpoint filtering are all
exercised by the same pass.

Budget roughly **30–40 minutes** of wall clock, most of it the crawl and the test
run rather than the model.

---

## 0. Before you start

```bash
cd smart-test-suite
git log --oneline -1        # expect 736fe4f
pnpm install && pnpm build
pnpm verify                 # expect 31 lines starting "ok"
```

If `pnpm verify` is not clean, stop — the run will not tell you anything useful
about the site while the tool's own checks are failing.

**One environment note.** The repo currently lives under OneDrive. OneDrive's
sync has already caused a `.git/index.lock` failure once in this project, and it
also holds file handles that can make Playwright's writes flaky. Moving to
`C:\Users\bhanu\dev\smart-test-suite` before a long run is worth the five
minutes.

---

## 1. Environment

```bash
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
LLM_API_KEY=<your Google AI Studio key>

LLM_MODEL=gemini-3.5-flash-lite      # default for cheap, high-volume stages
LLM_MODEL_PLAN=gemini-3.1-pro        # planning wants judgement
LLM_MODEL_GENERATE=gemini-3.6-flash  # codegen wants instruction-following
LLM_MODEL_VISION=gemini-3.6-flash    # must be multimodal — flash-lite may not be

LLM_CONTEXT_BUDGET=600000
LLM_MAX_OUTPUT_TOKENS=32000

DATA_DIR=./data
```

Nothing loads `.env` automatically. Use `node --env-file=.env ...` or export the
variables.

**Don't trust those model ids from me** — they came from your AI Studio dashboard
weeks ago and Google renames things. The CLI validates the id against the
provider's `/models` list *before* doing any work and prints the closest matches
if it misses, so a wrong name costs you one second rather than a wasted crawl.

---

## 2. Create the project **with the interaction sweep on**

This is the setting that matters most, and it is off by default for good reason —
it is the first thing the crawler does that acts on a site rather than reading
it. demoqa is a practice site, so it is the right place to turn it on.

Via the API:

```bash
curl -X POST localhost:3000/api/projects \
  -H 'content-type: application/json' \
  -d '{"name":"demoqa-v03","targetUrl":"https://demoqa.com/"}'

curl -X PATCH localhost:3000/api/projects/<id> \
  -H 'content-type: application/json' \
  -d '{"allowWrites":true,"crawl":{"observeInteractions":true,"maxPages":60,"maxInteractionsPerPage":12}}'
```

Or edit `data/projects/<id>/project.json` directly — the CLI reads the file, not
the database:

```json
{
  "allowWrites": true,
  "crawl": { "observeInteractions": true, "maxPages": 60, "maxInteractionsPerPage": 12 }
}
```

`allowWrites: true` is deliberate here. demoqa is a practice target, and without
it every form-submit case is skipped and the round-trip oracles never execute.

---

## 3. Run the stages

```bash
node packages/cli/dist/index.js crawl    --project <id>
node packages/cli/dist/index.js profile  --project <id>
node packages/cli/dist/index.js plan     --project <id>
node packages/cli/dist/index.js data     --project <id>
node packages/cli/dist/index.js generate --project <id>
node packages/cli/dist/index.js test     --project <id>
node packages/cli/dist/index.js vision   --project <id>
```

Keep the console output — `> run.log 2>&1` on each, or one combined log.

`vision` is last and separate on purpose: it produces nothing that can fail a
build, so it is not part of the pipeline's verdict.

---

## 4. What to watch, stage by stage

### crawl

- `interactions observed` must be **non-zero**. If it is 0, `observeInteractions`
  did not take and the whole point of the run is lost — stop and fix it.
- `auth flows detected` should find `registration@/register` and `login@/login`.

### plan

Two log lines carry the verdict:

```
plan: oracles — N implicit, N derived, N declared
plan: N case(s) total, N out-of-scope note(s)
```

- **`derived` should be the largest group.** That is the whole point of the new
  prompt. If it is zero, the planner ignored the round-trip/invariant table.
- Any `smoke` or `console` cases mean it ignored the instruction not to plan
  what the battery already covers.
- A warning that over half the plan rests on assumed business rules means the
  verdicts are provisional — expect false failures.

### generate

- `health battery covers all N crawled page(s)` — deterministic, no model.
- `ignoring N third-party endpoint(s)` — should be **17**.
- Repeated `rejected (attempt 1/2)` means the model is not respecting the
  selector rules. The fix is a stronger `LLM_MODEL_GENERATE`, never looser
  validation.

### test

This is the payload. The four things I most want to know:

| # | Expectation | Why it matters |
|---|---|---|
| 1 | Health battery **green** on demoqa's own code | 47 of 49 pages carry third-party noise; if the battery fails on it, the same-origin filter is wrong |
| 2 | `content covered by a third-party frame` fires on **/webtables** and **/text-box** | the banner over the sidebar, measured rather than eyeballed |
| 3 | The same check stays **silent** on `/login` | its ads are correctly in the rail; a firing here is a false positive |
| 4 | `text rendered behind other text` fires on `/login` **only in the expanded test** | the sidebar overlap — and the closed-state test must stay green |

**#4 is the one I am least sure of.** The 30% overlap threshold is tuned against
a fixture I built, not against demoqa's real geometry. If it stays silent, that
is information, not failure — send me the run and I will look at the actual
numbers rather than guess at the threshold.

### vision

- `measured:N observed:N judgement:N` in the completion line.
- **If `measured` is 0, the grounding is not reaching the model.** The crawl
  facts are being sent; a model that never cites them is not using them, and the
  prompt needs work.
- `covers-content` verdicts should land on the pages with the bottom banner.

---

## 5. Then run one command

```bash
node scripts/summarise-run.mjs --project <id>
```

It reads the artifacts — inventory, plan, results, visual — and prints the run
scored against `docs/demoqa-benchmark.md`: the first/third-party endpoint split,
the oracle tier mix, which oracles actually fired and how many only fired once
menus were opened, and whether any failure is in a model-written test rather than
a deterministic one.

**Send me that output plus the log.** It is far more useful than the raw logs,
and it is the same thing I would reconstruct by hand.

---

## 6. Things that may go wrong, and what each means

| Symptom | Reading |
|---|---|
| `interactions observed: 0` | the flag did not take. Nothing else from this run is worth analysing. |
| Battery fails on 40+ pages | the same-origin filter is not working — a regression in `watchHealth`. |
| `text rendered behind other text` fires on many unrelated pages | the 30% threshold is too loose for real markup. Send examples; I will raise it. |
| The expanded pass adds ~3 minutes | expected: ~82 disclosure controls across 41 routes, one reload each. |
| A layout test clicks something that navigates | it reloads between controls, so it self-corrects; only the time is wasted. |
| `plan: 0 derived` | the planner ignored the new table. A stronger `LLM_MODEL_PLAN` is the first thing to try. |
| Rate limits on the free tier | drop `VISION_PAGES_PER_BATCH` to 2 and re-run `vision` alone; the other stages are already few, large calls. |

---

## 7. What this run does *not* cover

Being explicit so the result is not over-read:

- **Docker is still unproven.** The headline claim is "ships as one image" and it
  has never been built. Nothing here tests that.
- **`heal` still never executes** — it is implemented but not wired into the test
  stage.
- **Derived-oracle checks are model-written**, so they carry the model's error
  rate. A round-trip test passing here is weaker evidence than a battery check
  passing.
- **Eight `/books` detail pages are invisible** — the route pattern drops the
  query string, so nine pages collapse to one.
