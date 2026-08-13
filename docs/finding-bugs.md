# How to find bugs in a website you know nothing about

This is the method Smart Test Suite implements. It is written to be usable by a
person without the tool, and it is the specification the tool is built against.

The full research it derives from, with sources, is in
[`research/bug-taxonomy.md`](research/bug-taxonomy.md).

---

## The thing that makes this hard

A test does two things: it *acts*, and it *decides whether what happened was
wrong*. The second half is called the **oracle**, and it is where automated
testing actually fails.

Driving a browser is a solved problem. Knowing that the total should have been
£14.97 rather than £14.79 is not, because that fact lives in a specification, or
in somebody's head, and a tool pointed at a URL has neither. Barr et al.'s survey
of the oracle problem states it formally: an oracle is a *partial* function.
For most interesting behaviour of most programs, no complete automatable oracle
exists.

So **"find all the bugs" is not a goal.** Anything promising it is either lying
or about to generate a lot of confident nonsense. The realistic goal is narrower
and much more useful:

> Exhaust the defects that are wrong *without* a specification. Route everything
> else to a human, labelled honestly as a question rather than a finding.

Every serious false positive this tool has produced came from crossing that line
— asserting something it believed but had never observed. The tiers below exist
to make that line explicit rather than a matter of the model's mood.

---

## The four tiers

Classify every check you are considering by **where the knowledge that it is
wrong comes from**.

| Tier | Where "wrong" comes from | Automate it? |
|---|---|---|
| **Implicit** | Nothing. Broken is broken. A crash is a crash on any site in any domain. | Yes, unconditionally, on every page |
| **Derived** | A relation between two observations of the same system. What you saved vs what you read back. | Yes — no spec needed, both sides come from the system |
| **Declared** | A fact a human supplied: a formula, a role matrix, a locale list, a budget. | Yes, *after* the one conversation |
| **Judgement** | An opinion about intent, quality or purpose. | **No.** Ask a question; never emit a verdict |

The test for **Judgement**: if you cannot state the observable without the words
*should*, *properly*, *reasonable*, *appropriate*, *user-friendly* or *correctly*,
it is a judgement, and any automated pass/fail on it is a guess.

---

## Tier 1 — Implicit. Run these on every page, always.

No specification, no configuration, no thought required. Cheap enough that
sampling them makes no sense: run all of them on all pages.

| Check | Oracle | Status |
|---|---|---|
| Uncaught JavaScript error | a `pageerror` fired | shipped |
| Console error during load | a `console` message of type `error` | shipped |
| Failed network request | a `requestfailed` that is not an abort | shipped |
| 4xx / 5xx on a subresource | a `response` with status ≥ 400 | shipped |
| Server error on navigation | the document's own response status ≥ 400 | shipped |
| Mixed content | an `http:` request from an `https:` document | shipped |
| Broken image | `img.complete && img.naturalWidth === 0` | shipped |
| Leaked template placeholder | `[object Object]`, `{{expr}}`, `${expr}`, `NaN` in visible text | shipped |
| Duplicate DOM `id` | the HTML spec requires uniqueness — no app spec needed | shipped |
| Wrong document encoding | `document.characterSet !== 'UTF-8'` | shipped |
| Content covered by an ad | a first-party control whose hit-test returns a cross-origin frame | shipped |
| Text rendered on top of text | two unrelated text runs whose glyph rectangles overlap by a third or more | shipped |
| Broken internal link | same-origin `href` returning 4xx/5xx | not yet |
| Renderer crash | a `crash` event on the page | not yet |
| Hang | action exceeds a wall-clock budget with no DOM change and no request in flight | not yet |

### Layout defects are implicit oracles too, if you measure them

"Does this page look right" is a judgement and belongs in Tier 4. But two
layout questions are measurements, and the distinction is the browser's own
hit-testing:

- **Is this control covered?** `document.elementFromPoint` answers exactly what
  would receive a click at a point. If the answer at a link's centre is a
  cross-origin frame, the user cannot click that link. No spec required.
- **Is this text on top of that text?** Compare the *glyph* rectangles of two
  text runs, taken from a `Range`. Element boxes will not do — they are far
  larger than their letters and report collisions between things that visibly
  do not touch. Nor will `elementFromPoint`: it hit-tests boxes, and text that
  has overflowed its container is by definition outside its own box, which is
  the commonest way this defect happens.

**Measure both again after opening things.** Collapsed markup lies. A menu
label that fits while its group is shut can overflow the moment it opens and
land on the submenu beneath it, and the closed page shows no sign of it. Open
the page's disclosure controls one at a time — reloading between them, so the
finding can name which control caused it — and re-measure in each state.

Implemented in `packages/core/src/generator/health.ts`, rendered
deterministically. **No model writes any of this**, because a model asked to
write "a test that the page loads without errors" once produced a spec asserting
a link was visible, which passed green on a page that was throwing two uncaught
exceptions. Boilerplate this exact does not need judgement, and inviting
judgement is how the assertion goes wrong.

### Two filters that decide whether anyone reads the output

**Only assert on same-origin failures.** Real sites carry ads, analytics and chat
widgets that break constantly, and that breakage is not the site's defect. On
demoqa, 47 of 49 crawled pages carried a console error or failed request, and
**every single one came from a Google ad frame** — 152 findings, zero of them
about demoqa. A battery that fails all of them is an alarm nobody reads, which is
worse than no alarm. Third-party breakage is recorded as a test annotation so it
stays visible, and never asserted on.

**Warnings are not errors.** Deprecation notices and dev-mode chatter are routine.
Only `console.error` counts. Likewise a Content-Security-Policy violation in
Report-Only mode is, by the spec's own definition, not enforced — failing on it
means asserting against the author's stated intent.

The ignore list is deliberately tiny, and each entry has to be defensible as
*definitionally not a failure*. An ignore list is where a health check goes to
die.

---

## Tier 2 — Derived. This is where the real bugs are.

These need no specification because the oracle is a **relation between two
observations**. That is the metamorphic-testing move: it is far easier to state a
property that must hold between two runs than to state what any single run should
produce.

| Class | The relation that must hold |
|---|---|
| **Round-trip** | Enter a value, save, reload, read it back. Identical. |
| **Silent truncation** | A long value is stored whole *or* rejected visibly. Silently cut short is always a defect. |
| **Encoding round-trip** | `O'Brien`, `é`, `日本語`, `<`, `&` survive a save unchanged — and survive a *second* save unchanged, which catches double-escaping. |
| **Back button** | After `goBack()`, the state is the one you left. Not blank, not expired, not a state that never existed. |
| **Reload idempotency** | Reloading after a successful action creates no second entity and shows no resubmission prompt. |
| **Double submit** | Two fast clicks create exactly one thing. |
| **Client/server disagreement** | Whatever the form's own `required` / `maxlength` / `pattern` refuses, the server must also refuse. *The form's own attributes are the specification* — this is why it needs no external document. |
| **Pagination** | Walk every page: no duplicate rows, and the union size matches the reported total. |
| **Sorting** | Ordered *and* a permutation — exactly the same rows as before, none added, none lost. The second half catches the common real bug. |
| **Filtering** | Results are a subset of unfiltered; every row matches; adding a second term never *increases* the count. |
| **Deep link** | Opening the current URL in a fresh context reaches the same state. |
| **Logged-out deep link** | An authenticated URL either challenges or redirects to login **and returns you to the target afterwards**. |
| **Session isolation** | Two browser contexts with different logins never see each other's data. |
| **Stale state after logout** | After logging out, Back must not render authenticated content. |
| **Lost update** | Two contexts editing one entity: the read-back is one of the two writes, and losing one is signalled. |
| **Count boundaries** | Drive a list to 0 items, then 1, then many. At each point, Tier 1 must still pass. |
| **Non-determinism** | Run the same scenario N times. Divergence means a race — though it cannot tell you whether the race is in the app or the test. Report, do not fail. |

Status: **the planner now plans against this table** (prompt 02) and the
generator writes them, but only the Tier 1 battery is deterministic. Turning the
high-value entries here into deterministic templates rather than model-written
prose is the next substantial piece of work.

Prerequisite: the crawler must first *observe* what a control does rather than
letting the model predict it. Predicting post-interaction state from static
markup is where every wrong assertion in this project's history came from.

---

## Tier 3 — Declared. One conversation buys a lot.

Fully automatable, but only after a human states one fact. The tool's job is to
**ask precisely once, then assert forever.**

| Class | What the human must supply |
|---|---|
| Calculation / business rule | The formula, or a reference implementation |
| Authorization matrix | Role × action × resource. Highest bug yield of anything on this page. |
| Uniqueness constraints | Which fields must be unique |
| Domain validity | Which field is an email, an IP, an age |
| Required fields not in the DOM | Which ones (if `required` is in the DOM it drops to Tier 2) |
| i18n | The locale list and key convention |
| Performance | The budget number. Without it, "slow" is a judgement. |
| Visual regression | An approved baseline. Diffing is mechanical; *deciding which side is right* is not. |

The tool currently marks these `declared` in the plan and warns when more than
half a plan rests on assumed rules, because those verdicts are provisional and
should read that way.

---

## Tier 4 — Judgement. Emit questions, never verdicts.

Missing functionality. Right behaviour, wrong requirement. Usability and workflow
friction. Aesthetics and brand. Microcopy quality. Whether an empty state is
*friendly*. Information architecture. Domain correctness with no reference.

This is the majority of what users actually perceive as quality, and this tool
will not find any of it. Say so rather than pretending otherwise.

### Checks that look like Tier 1 but are Tier 4 in disguise

Reject these in review. Each one is a guess wearing an assertion's clothes:

- "Any `console.warn` is a defect" — warnings are routine.
- "Any 4xx is a defect" — a 401 on an unauthenticated probe is correct behaviour.
- "A horizontal scrollbar is a defect" — only against a declared viewport.
- "Slower than 2s is a defect" — only against a declared budget.
- "There should be a confirmation before delete" — pure intent guess.
- "The empty state should say something friendly" — judgement. But *"the empty
  state must not throw or leak placeholders"* is Tier 1 and mechanical. That
  split is the sharpest edge in this whole document.

---

## Applying it to a site you have never seen

1. **Crawl.** Enumerate pages, forms, fields with their constraints, tables,
   pagination controls, and the navigation graph.
2. **Run Tier 1 everywhere.** Free, certain, complete. Do not sample.
3. **Read what the site says about itself.** Headings and the prose beneath them
   very often state the exact hazard a section presents. On one target, every
   section described its own trap and the planner had never been shown a word of
   it; showing it moved challenge-targeted coverage from zero to roughly a third.
4. **Enumerate Tier 2 by structure, not by inspiration.** Every form gets
   round-trip, truncation and encoding. Every table gets pagination, sorting and
   filtering. Every navigation edge gets back-button and deep-link. Every
   mutating action gets reload-idempotency and double-submit. This is a checklist,
   not a creative act — which is exactly why it can be automated.
5. **Ask for the Tier 3 facts once**, and only the ones that unlock the most
   checks. The role matrix first.
6. **Write down the Tier 4 questions** and hand them to a person.

## Two rules that keep the output trustworthy

**Never emit a Tier 4 verdict.** A question with a screenshot attached is
valuable. The same thing phrased as a failing assertion is noise that teaches
people to ignore the suite.

**Every finding must carry its oracle.** "Failed: `pageerror` fired —
`TypeError: Cannot read properties of undefined`" is actionable. "Failed: the
page looks wrong" is unfalsifiable. Because oracles are partial by nature, a
finding without its oracle cannot be argued with, and anything that cannot be
argued with will eventually be ignored.
