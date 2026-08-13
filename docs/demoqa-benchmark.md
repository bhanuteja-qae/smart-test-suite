# demoqa.com — the reference target

demoqa.com replaces webdriveruniversity's AI-Playground as this project's
benchmark. Playground is a set of deliberately-hostile widgets with a written
description of each trap; useful once, for proving the planner reads prose.
demoqa is closer to the thing that actually matters: an ordinary application
with real forms, a real REST API, a real login, and — critically — a page full
of third-party advertising, which is what every commercially-hosted site looks
like and what breaks naive tooling.

All numbers below come from the run-3 crawl (`data/projects/test3-ec94fb`),
49 pages, measured — not estimated.

---

## What the site actually contains

| | |
|---|---|
| Pages crawled | 49 (41 distinct route patterns; `/books?book=<isbn>` accounts for the difference) |
| Forms | 15, of which 2 are mutating |
| Endpoints captured | 19 |
| …belonging to demoqa | **2** — `GET /BookStore/v1/Book`, `GET /BookStore/v1/Books` |
| …belonging to Google ads / reCAPTCHA | **17** |
| Auth | `/register` → `/login`, correctly detected as a bootstrappable pair |
| Navigation edges | 1268, all inferred — the interaction sweep has never been run here |

Notable pages: `/automation-practice-form` (the richest form — 8+ fields with
`required` constraints), `/webtables` (CRUD plus search and a select),
`/text-box` (a clean round-trip target), `/swagger` (the BookStore API's own
OpenAPI document), `/broken` (deliberately broken links and images),
`/alerts` and `/modal-dialogs` (dialog hazards).

---

## The finding that reshaped the tool

**47 of the 49 crawled pages carry at least one console error or failed
request. Every single one of the 152 findings comes from a Google ad frame.
Zero are demoqa's.**

Under the previous console check — which asserted flatly that a page produced no
console errors and no failed requests — demoqa would have failed on 47 of 49
pages, for reasons having nothing whatever to do with demoqa. That is not a
benchmark result, it is an unusable tool.

This is why the health battery now asserts only on same-origin failures and
records third-party breakage as a test annotation instead. It is also why
Report-Only CSP violations are ignored: 46 of the 152 are
`[Report Only] Refused to frame 'https://www.google.com/'`, a policy demoqa has
deliberately not switched on.

The same reasoning drove first-party filtering of endpoints. Left unfiltered,
the profiler is told demoqa exposes `/gampad/ads` and `/recaptcha/api2/reload`,
and the generator spends model calls writing tests against Google's servers.

**Neither of these is a demoqa quirk.** Any ad-supported or analytics-carrying
site behaves this way. demoqa earned its place as the benchmark precisely by
exposing it.

---

## Scorecard

The AI-Playground benchmark counted "how many of the 24 documented challenges
have a test aimed at them", which measured *attempted* coverage and nothing more.
This one is harder to game.

### Must hold — regressions if they break

| # | Criterion | Status |
|---|---|---|
| 1 | Health battery reports **zero** findings on demoqa's own code | expected pass; needs a live run to confirm |
| 2 | All 152 third-party findings are annotated, not asserted | by construction |
| 3 | Exactly 2 endpoints reach the API generator | **verified** against the run-3 inventory |
| 4 | `/register` + `/login` detected as a bootstrappable pair | **verified** |
| 5 | Generated code compiles under `strict` + `noUncheckedIndexedAccess` + `noUnusedLocals` | **verified** in `scripts/verify-health-battery.mjs` |
| 6 | No test fills a field from a fixture key that does not match it | prompt rule added; not yet enforced in the validator |
| 7 | No test asserts a success path requiring credentials nobody supplied | prompt rule added; not yet enforced |

### Should hold — the coverage target

| # | Criterion | Status |
|---|---|---|
| 8 | `/text-box` gets a round-trip case: fill, submit, read the rendered output back | planner now has the rule; unmeasured |
| 9 | `/automation-practice-form` gets client/server-disagreement cases derived from its own `required` attributes | unmeasured |
| 10 | `/webtables` gets pagination, sorting and filtering invariants | unmeasured |
| 11 | `/broken` is *expected to fail* — it deliberately serves broken links and images, and the battery should say so | unmeasured |
| 12 | `/alerts` and `/modal-dialogs` produce no deadlock | dialogs are auto-dismissed by the battery |
| 13 | `/BookStore/v1/Books` gets an API test with a shape assertion | unmeasured |
| 14 | Drag-and-drop, file upload and the ad iframes appear in `outOfScope` with honest reasons | held in run 3 |

### Deliberately not measured

Anything requiring judgement about whether demoqa's widgets are *good*. The site
is a practice target; its usability is not under test.

---

## Known gaps against this target

1. **The interaction sweep has never run here.** All 1268 navigation edges are
   inferred from `href` attributes, none walked. Every remaining wrong-assertion
   class in this project traces to predicting post-interaction state instead of
   observing it, and this is the switch that fixes it.
2. **Derived-oracle checks are model-written, not deterministic.** Round-trip,
   double-submit and pagination invariants are structural enough to render
   deterministically the way the health battery is. Until they are, they carry
   the model's error rate.
3. **`/books` collapses nine detail pages into one route pattern.** The query
   string is dropped during normalisation, so eight book pages are never covered.
4. **`healEnabled` has still never executed** — it is not wired into the test
   stage.
5. **`/None`** appears in the crawl, reached from `/swagger`. Almost certainly a
   Swagger UI artefact rather than a demoqa defect, but it is the sort of thing
   the leaked-placeholder check exists to catch and it is worth confirming.
