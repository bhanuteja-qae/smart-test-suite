# A Defect-Class Taxonomy with Oracles, for an Automated Playwright Test Generator

Research synthesis, 2026-08-13. Scope: functional web-application defects.
**Out of scope:** accessibility (excluded by project decision). **Deferred:** security/OWASP scanning — noted once in §5.4 and not developed.

---

## 1. Framing: why "find all the bugs" is not a goal

### 1.1 The oracle problem, stated plainly

A test has two halves: *do something*, and *decide whether what happened was wrong*. The second half is the **test oracle**. Barr, Harman, McMinn, Shahbaz and Yoo's survey defines a test oracle formally as "a partial function from a test activity sequence to true or false" — **partial** being the load-bearing word. For most interesting behaviours of most programs, no total, automatable oracle exists. That gap is the oracle problem. ([Barr et al., *The Oracle Problem in Software Testing: A Survey*, IEEE TSE 41(5), 2015](https://eecs481.org/readings/testoracles.pdf))

The survey partitions oracles into four kinds, and this partition is the spine of this whole document:

| Oracle kind | Source of truth | Automatable? |
|---|---|---|
| **Specified** | A formal/semi-formal spec, contract, assertion, state machine | Yes, if a spec exists |
| **Derived** | Prior version, another implementation, docs, execution traces, *metamorphic relations* | Yes, if a reference or relation exists |
| **Implicit** | General knowledge of what "obviously broken" means — crashes, hangs, deadlocks, memory errors — needs **no** domain knowledge | **Yes, unconditionally** |
| **No automated oracle** | Human judgement | No |

An automated generator with no spec has **implicit** and **derived** oracles available, and nothing else. That is not a limitation to be engineered around; it is the shape of the problem.

### 1.2 The practitioner framing: oracles are heuristic, and they are all *consistency*

Michael Bolton defines an oracle as "a principle or mechanism by which we can tell if the software is working according to someone's criteria," and stresses that oracle heuristics are "guidelines, not edicts" — fallible by construction. ([Bolton, *Testing Without a Map*, Better Software, Jan 2005](https://www.developsense.com/articles/2005-01-TestingWithoutAMap.pdf))

Every oracle in the Rapid Software Testing tradition is a **consistency** claim: the product is inconsistent with *something* we believe it should agree with. This is why the mechanical/human line falls exactly where it does — some of those "somethings" are present in the browser (the product's own past DOM, its sibling pages, HTTP semantics, the data you just typed), and some live only in a person's head (purpose, users' desires, image).

### 1.3 What the realistic goal is

Not "find all the bugs." Three achievable goals, in order of value-per-engineering-hour:

1. **Exhaust the implicit-oracle surface.** Every uncaught exception, every failed request, every crash, every mixed-content block, every dead link, on every state the crawler can reach. These are unambiguous, need no spec, and produce near-zero false positives. This should be *complete*, not sampled.
2. **Exhaust the derived-oracle surface.** Metamorphic and round-trip invariants: what you write is what you read; sorting is a permutation; adding a filter term never grows the result set; the back button returns you to the state you left. These need no spec either — they are relations between two observations of the same system.
3. **Route everything else to a human, honestly labelled as a question, not a finding.** A generator that emits "the empty state should have said something friendlier" as a defect is emitting noise, because its oracle is a guess about intent.

The single most damaging failure mode for a tool like this is **dressing a Tier-C guess in Tier-A confidence.** Section 3's tiering exists to prevent that.

---

## 2. Tier definitions (read this before the tables)

| Tier | Meaning | Oracle kind (Barr et al.) | Generator behaviour |
|---|---|---|---|
| **A — Mechanical** | The observable that proves it wrong is available in the browser/HTTP layer with **no** human input, **no** spec, and **no** app-specific config. A violation is a defect (modulo an explicit allowlist). | Implicit, or derived-by-relation | Assert. Fail the build. |
| **B — Mechanical *given a declaration*** | The check is fully automatable, but it needs one small human-supplied fact first (a business rule, a locale list, a permission matrix, a baseline). Without that fact the check has no oracle. | Specified, or derived-from-baseline | Prompt once for the declaration; then assert. |
| **C — Human / spec required** | The "oracle" is a judgement about intent, quality, or purpose. Any automated verdict here is a **guess**, not a finding. | None automatable | Emit as a *question* or *observation*. Never as a pass/fail assertion. |

A class belongs in C if you cannot write down the observable without using the words *should*, *properly*, *reasonable*, *appropriate*, or *user-friendly*.

---

## 3. THE DEFECT CLASSES

### 3.1 TIER A — Mechanically checkable, no spec required

These divide into **A-I (implicit oracles: broken is broken)** and **A-D (derived oracles: two observations must relate)**.

#### A-I: Implicit oracles — "obviously wrong" with zero domain knowledge

| # | Class | What the user sees | ORACLE (the observable) | Playwright sketch |
|---|---|---|---|---|
| A1 | **Uncaught JavaScript error** | Feature silently does nothing; half-rendered UI | A `pageerror` event fired during the interaction | `page.on('pageerror', e => errors.push(e)); ... expect(errors).toEqual([])` |
| A2 | **Unhandled promise rejection** | Spinner never resolves; stale data | `console` message of type `error` matching unhandled-rejection, or a `pageerror` | `page.on('console', m => { if (m.type()==='error') errs.push(m.text()) })` |
| A3 | **Console errors during a flow** | Often invisible; precursor to A1 | Any `console` message with `type() === 'error'`. **Warnings are not defects** — do not assert on them. | as A2, filtered to `'error'` |
| A4 | **Renderer crash / tab death** | "Aw, snap"; page blank | `crash` event on the Page | `page.on('crash', …)` |
| A5 | **Failed network request** | Missing image, dead feature, empty list | `requestfailed` event (DNS, connection reset, blocked, aborted) | `page.on('requestfailed', r => fails.push({url:r.url(), err:r.failure()?.errorText}))` |
| A6 | **Server error on a subresource** | Missing asset; API call silently swallowed | A `response` with `status() >= 500`, or `>= 400` on a request the app itself issued and did not handle | `page.on('response', r => { if (r.status()>=500) bad.push(r.url()) })` |
| A7 | **Server error on navigation** | 500 page / stack trace | Navigation response `status() >= 500`, or body containing a framework stack-trace signature | `const resp = await page.goto(u); expect(resp!.status()).toBeLessThan(500)` |
| A8 | **Broken internal link** | 404 on click | For every same-origin `a[href]` reachable from a crawled state: HEAD/GET returns 4xx/5xx. Automating this is the whole premise of the [W3C Link Checker](https://github.com/w3c/link-checker). Also covers **broken fragment targets** (`#id` with no matching element) — see [w3c/node-linkchecker](https://github.com/w3c/node-linkchecker). | collect `href`s, then `request.get(href)` in an `APIRequestContext`; assert `<400` |
| A9 | **Mixed content** | Broken images on HTTPS; blocked scripts | An `http:` subresource request from an `https:` document. Browsers auto-upgrade images/audio/video and **block** scripts, stylesheets, iframes, fonts, fetch/XHR — the block is observable as `requestfailed` plus a console warning. ([MDN, *Mixed content*](https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content)) | assert no request URL starts `http://` when `page.url()` starts `https://` |
| A10 | **Broken / zero-dimension image** | Alt text or empty box where a picture should be | `img.naturalWidth === 0 && img.complete === true` | `page.$$eval('img', is => is.filter(i => i.complete && i.naturalWidth===0).map(i=>i.src))` |
| A11 | **Leaked placeholder / serialization artefact** | Literal `{{user.name}}`, `undefined`, `NaN`, `[object Object]`, `%s`, `null`, `Lorem ipsum`, `TODO` rendered as content | Visible text node matching a fixed pattern set. This is an implicit oracle in the strict sense: no domain knowledge is needed to know `[object Object]` is not a product name. | `expect(await page.locator('body').innerText()).not.toMatch(/\[object Object\]\|undefined\|NaN\|\{\{.+?\}\}/)` |
| A12 | **Duplicate DOM `id` / malformed markup** | Odd focus and label behaviour; JS grabbing the wrong node | HTML spec says `id` must be document-unique — so this is a *specified* oracle that ships with the platform, no app spec needed. Hendrickson's cheat sheet already lists the [W3C HTML validator](https://validator.w3.org/) as a standing web test. Mesbah & van Deursen use **DOM validity** as a generic invariant/oracle in ATUSA. | `page.$$eval('[id]', …)` group-by-id, assert all counts === 1 |
| A13 | **Uncaught native dialog** | Flow hangs waiting on an `alert`/`confirm` nobody handled | A `dialog` event at a point where the test did not expect one | `page.on('dialog', d => { unexpected.push(d.message()); d.dismiss() })` |
| A14 | **Missing/incorrect charset declaration → mojibake** | `Ã©` instead of `é` | Document encoding is not UTF-8, or a round-tripped non-ASCII string renders with replacement chars. W3C ships an [i18n Checker](https://validator.w3.org/i18n-checker/about) and an [i18n test suite](https://www.w3.org/International/i18n-tests/) for exactly this. Pairs with A-D3. | `expect(await page.evaluate(() => document.characterSet)).toBe('UTF-8')` |
| A15 | **Hang / non-response** | Spinner forever | Action exceeds a fixed wall-clock budget with no DOM mutation and no in-flight request. Barr et al. classify performance degradation and hangs under **implicit** oracles. | race an action against `page.waitForTimeout` + `waitForLoadState('networkidle')` |

*Note on A6/A7:* a 404 is only a defect if the **app itself** requested it. A 404 returned to a deliberate probe is data, not a bug. Encode this: only assert on requests initiated by the page, not by the test.

#### A-D: Derived oracles — invariants and metamorphic relations

These need no spec because the oracle is a *relation between two observations*, which is precisely the metamorphic-testing move: "it is simpler to reason about relations between outputs of a program than to fully understand or formalise its input-output behaviour." ([Segura, Fraser, Sánchez, Ruiz-Cortés, *A Survey on Metamorphic Testing*, IEEE TSE 42(9), 2016](https://eprints.whiterose.ac.uk/id/eprint/110335/1/segura16-tse.pdf))

| # | Class | What the user sees | ORACLE (the relation that must hold) | Playwright sketch |
|---|---|---|---|---|
| AD1 | **CRUD round-trip inconsistency** | "I saved it and it came back wrong / blank / truncated" | Write value *v*, read it back: the rendered value must equal *v*. Hendrickson's **CRUD** and **Follow the Data** heuristics ("Enter → Search → Report → Export → Import → Update → View, verifying data integrity at each step"). | `await fill(v); await save(); await reload(); await expect(field).toHaveValue(v)` |
| AD2 | **Silent truncation** | Long name saved, comes back cut at 50 chars, no warning | Round-trip a string of length *n* over the boundary set; either the value is preserved **or** an error is shown. Silent partial acceptance is always a defect. Hendrickson's string lengths: 255, 256, 257, 1000, 1024, 2000, 2048+. | round-trip loop over the length set; assert `stored === sent \|\| errorVisible` |
| AD3 | **Encoding / escaping round-trip corruption** | `O'Brien` → `O&#39;Brien`; emoji → `??`; accented chars → mojibake; double-escaping on second save | Round-trip Hendrickson's string attack set: accented chars, CJK, `" ' \` \| / \ , ; : & < > ^ * ?`, leading/multiple spaces, `^M`. Value in === value out, and **stable under repeated save** (save twice ⇒ same stored value; catches double-escaping). | round-trip each; then save-twice-and-compare |
| AD4 | **Back-button incompatibility** | Back lands on a blank/broken/expired page, or on a state that never existed | The DOM state after `goBack()` must be equivalent to the previously-observed state at that history index. This is a named generic invariant in Mesbah & van Deursen's ATUSA (alongside DOM validity, error messages, discoverability). Hendrickson's Web Tests lead with "Back (watch for 'Expired' messages and double-posted transactions)". | snapshot state hash per step; `await page.goBack(); expect(hash(dom)).toBe(prev)` |
| AD5 | **Reload / refresh non-idempotency** | F5 re-posts the order; "Confirm Form Resubmission" | After a successful state-changing action, `reload()` must not create a second entity and must not surface a resubmission prompt. The canonical fix is [Post/Redirect/Get](https://en.wikipedia.org/wiki/Post/Redirect/Get); the check is the absence of PRG. | act → `page.reload()` → assert entity count unchanged and no `beforeunload`/resubmit dialog |
| AD6 | **Double-submit / duplicate creation** | Two identical orders from one impatient double-click | *n* rapid submits produce exactly 1 created entity. Related: [RFC 9110 §9.2.2](https://datatracker.ietf.org/doc/html/rfc9110) defines idempotency — repeating an idempotent request must leave the same server state, so replaying a PUT/DELETE must not change the observed count. | `await Promise.all([click(), click()]); expect(await countRows()).toBe(before+1)` |
| AD7 | **Client-side validation bypass** | Server stores what the browser refused to send | The form's own client rules are the spec. Strip `required`/`maxlength`/`pattern`/`disabled` via JS, or replay the request through `APIRequestContext`, and submit. If the server **accepts** what the client rejected, the two validators disagree — that inconsistency is the oracle. (No security claim needed; this is Bolton's *Product* consistency heuristic.) | read constraints from DOM → `request.post(url, {data: violatingPayload})` → assert non-2xx |
| AD8 | **Pagination invariants** | Rows vanish or appear twice as you page | Walk all pages: (a) union of page contents has no duplicate keys; (b) `|union| === reported total`; (c) page sizes are `pageSize` except the last. | crawl pages, collect row keys, assert set-size and uniqueness |
| AD9 | **Sorting invariants** | "Sorted by date" isn't | (a) The sorted sequence is **monotonic** under the column's comparator; (b) the sorted set is a **permutation** of the unsorted set — same multiset, same cardinality; (c) sorting is stable across pagination (page 2 of sorted ≠ page 2 of unsorted re-sorted locally). (b) catches the common real bug: sorting silently drops or duplicates rows. | capture unsorted keys; click header; assert `isMonotonic(vals)` and `multisetEq(keysBefore, keysAfter)` |
| AD10 | **Filtering invariants (metamorphic)** | Filter returns rows that don't match; or returns *more* results | (a) `result(filter) ⊆ result(no filter)`; (b) every returned row satisfies the predicate; (c) **adding** a conjunctive term never increases the count. This is the classic search MR — Zhou et al. tested Google/Yahoo with `Count(q) ≥ Count(q + k)`. (via [Segura et al. survey](https://eprints.whiterose.ac.uk/id/eprint/110335/1/segura16-tse.pdf); Zhou et al., *Automated functional testing of online search services*, STVR 22(4), 2012) | `expect(countWith(a,b)).toBeLessThanOrEqual(countWith(a))` and subset check |
| AD11 | **Search MR: order/case/whitespace insensitivity** | Same query, different results depending on typing | Where the UI presents a term list, `result("a b") === result("b a")`; leading/trailing whitespace has no effect. Only assert where the UI itself implies unordered terms — otherwise Tier C. | compare result key sets |
| AD12 | **Deep-link / bookmark state loss** | Copy URL, paste in new tab, land somewhere else | The DOM state reached by navigating directly to `page.url()` in a fresh context must be equivalent to the state that produced that URL. (ATUSA's "discoverability" invariant family; Hendrickson: "Bookmark the URL", "Hack the URL".) | hash state → `newContext()` → `goto(url)` → compare hash |
| AD13 | **Unauthenticated deep-link leakage / wrong redirect** | Bookmark opened while logged out shows the page, or dumps you at a generic home page losing the target | In a fresh unauthenticated context, an authenticated URL must either (a) render an auth challenge, or (b) redirect to login **and return to the original URL after login**. Losing the return target is the mechanically detectable half. Hendrickson: "Select Bookmark when Logged Out". | logged-out `goto(deepUrl)` → login → `expect(page).toHaveURL(deepUrl)` |
| AD14 | **Session state bleed across contexts** | Tab A's data appears in Tab B's account | Two `BrowserContext`s with different logins must not observe each other's entities. Hendrickson's **Multi-User** heuristic. | two contexts, create in A, assert absent in B |
| AD15 | **Stale state after logout (back-button)** | Log out, press Back, private data still on screen | After logout, `goBack()` must not render authenticated content — it must re-challenge. Combination of AD4 and session handling. | `logout(); await page.goBack(); expect(privateLocator).toBeHidden()` |
| AD16 | **Concurrency / lost update** | Two edits, one silently wins | Same entity edited from two contexts; the second write must either conflict-error or produce a defined merge — it must not silently discard the first without any signal. Detectable as: read-back equals neither write. Hendrickson: "Simultaneous create, update, delete from two accounts or same account logged in twice." | interleave writes in two contexts; assert readback ∈ {v1, v2} and a conflict signal if v1 lost |
| AD17 | **Non-determinism / order-dependence (race)** | Works on your machine, fails in CI | Run the same generated scenario *n* times in identical conditions; divergent outcomes indicate a race in the app **or** in the test. Empirically, web flakiness concentrates in DOM-event interaction and async waits — see [*An Empirical Study of Web Flaky Tests*, ICSE 2025](https://orbilu.uni.lu/handle/10993/65305) and [*An Empirical Study of Flaky Tests in JavaScript*, 2022](https://arxiv.org/abs/2207.01047). **Caveat: this oracle cannot by itself distinguish an app race from a test race.** Report as "non-deterministic", triage manually. | repeat-N harness; compare result + DOM hash |
| AD18 | **Count-boundary state corruption (0 / 1 / many)** | Deleting the last row breaks the table; "1 items" | Apply Hendrickson's **Count** (0, 1, Many) and **Dependencies** heuristics: delete down to 0 and re-read; the page must still satisfy all Tier-A implicit oracles (no A1/A3/A11). This is mechanical because the assertion is "no implicit-oracle violation", not "the empty state is good". | drive counts to 0/1/N; re-run the A-I battery at each |
| AD19 | **History-consistency regression (a.k.a. golden-state drift)** | A page that worked last release now doesn't | Bolton's **History** heuristic mechanised: compare current DOM/route/network-shape against a stored baseline from the previous run. Purely derived; no spec. Change detection is mechanical, **change adjudication is Tier B**. | store per-state hash + normalized DOM; diff on next run |

---

### 3.2 TIER B — Mechanical *only after* a human declares one fact

These are the classes where an automated verdict is legitimate but the tool must first be **told** something. The generator's job here is to *ask a precise question once*, then assert forever.

| # | Class | User-visible failure | ORACLE | What the human must declare first |
|---|---|---|---|---|
| B1 | **Calculation / business-rule error** | Cart total is wrong; tax off by a cent | An independently computed expected value | The formula, or a reference implementation. Kaner's appendix ("Calculation Errors": wrong formula, truncation and roundoff, wrong order of operators, overflow/underflow) is the checklist of *how* it goes wrong, not the oracle. |
| B2 | **Required-field / constraint enforcement** | Blank required field accepted | Submit violating the constraint ⇒ rejection + message | Which fields are required, unless the DOM declares it (if `required` is in the DOM, this drops to **AD7** and becomes Tier A) |
| B3 | **Uniqueness constraint violated** | Two users with the same email | Create duplicate ⇒ must be rejected | Which fields are unique. Hendrickson lists "Violates Uniqueness Constraint" under General data attacks. |
| B4 | **Authorization matrix hole** | Role B can act on Role A's data | For each (role, action, resource): permitted ⇒ 2xx; forbidden ⇒ 403 and no state change | The role × action matrix. Once declared, exhaustively automatable — highest bug-yield Tier B class. |
| B5 | **Domain-rule input validation** | `999.999.999.999` accepted as an IP; age `-1`; email with no `@` | Domain-invalid input must be rejected | Which field is which domain type. Hendrickson's "General" data attacks name exactly these three examples. |
| B6 | **Untranslated / missing i18n strings** | Raw keys like `checkout.button.submit` | For each configured locale, no rendered text matches the key pattern and no string is identical to the source locale where a translation exists | The locale list + key naming convention |
| B7 | **Locale-dependent format errors** | `1.234.567,89` parsed as `1.234` | Round-trip numbers/dates per locale (Hendrickson: European style `1.234.567,89`, date formats, DST changeover, Feb 29 in non-leap years, always-invalid days) | Which locales are supported |
| B8 | **Cross-browser divergence** | Works in Chrome, broken in WebKit | Same scenario, N engines, compare outcome + DOM. Automated cross-browser compatibility testing is an established line of work (Mesbah & Prasad, ICSE 2011, referenced in [Mesbah et al., ACM TWEB 6(1), 2012](https://people.ece.ubc.ca/amesbah/resources/papers/tweb-final-old.pdf)). | Which engines are in scope. **Divergence detection is mechanical; deciding which side is correct is Tier C.** |
| B9 | **Visual regression** | Layout broke | Screenshot diff vs baseline | An approved baseline. Same caveat as B8: *diff* is mechanical, *defect* is a judgement. |
| B10 | **Performance budget breach** | It got slow | Measured metric > declared budget | The budget number. Without it, "slow" is Tier C. |
| B11 | **Error-message adequacy** | "An error occurred." | *Presence* of an error indicator on an invalid submit is Tier A (AD7). *Whether the message identifies the field and the remedy* is a rubric check. | The message rubric (e.g. "names the field, states the constraint"). Kaner's appendix treats "Help text and error messages" and "Failure to report an error" as distinct classes — the second is mechanical, the first is not. |

---

### 3.3 TIER C — Requires a human or a real specification

**Be strict here.** Every class below is one where a plausible-sounding automated check is really a guess about intent. Listing them matters: the generator should surface them as *questions to a human*, and must never emit a pass/fail verdict.

| # | Class | Why it is NOT mechanical |
|---|---|---|
| C1 | **Missing function** | Nothing in the DOM tells you a feature that ought to exist is absent. Kaner's appendix lists "Missing function", "Wrong function", "Doesn't do what the user expects" — all require knowing the intent. Bolton's **Purpose** and **Users' Desires** oracles are human-only. |
| C2 | **Right behaviour, wrong requirement** | The app is internally consistent and does something correctly — just not the thing anyone wanted. No invariant is violated. |
| C3 | **Usability / workflow friction** | HTSM's *Usability* (learnability, operability). "Too many clicks" has no observable threshold. |
| C4 | **Charisma / aesthetics / brand image** | HTSM's *Charisma*; Bolton's **Image** oracle. Explicitly about how the org wants to be perceived. |
| C5 | **Content, tone, and microcopy quality** | Grammar checkers give you signal, not verdicts. |
| C6 | **Empty-state / zero-data experience quality** | "Should show a friendly message" is a **guess about intent**. What *is* mechanical is AD18: the empty state must not throw or leak placeholders. Keep the two separate. |
| C7 | **Information architecture / navigation sensibility** | Reachability is mechanical (crawl); *good* structure is not. |
| C8 | **Data-privacy expectations** | What *should* be visible to whom is B4 once declared; what is *appropriate* to collect and show is a policy judgement. |
| C9 | **Domain correctness with no reference** | Medical dosing, tax rules, pricing tiers. Absent a reference implementation or oracle table, an automated "expected value" is fabricated. This is the human-oracle-cost problem Barr et al. devote a section to. |
| C10 | **"Comparable products" divergence** | Bolton's **Comparable Products** oracle. Competitor behaviour is a prompt for a conversation, not an assertion. |

**Explicit anti-patterns — checks that look Tier A but are Tier C guesses.** Reject these in code review of the generator:

- "Any `console.warn` is a defect" — warnings are routine (deprecations, dev-mode notices). Only `error` is Tier A.
- "Any 4xx is a defect" — 401 on an unauthenticated probe and 404 on a probe URL are correct behaviour.
- "A horizontal scrollbar at width *W* is a defect" — only if *W* is a declared supported viewport (Tier B).
- "Response > 2s is a defect" — only against a declared budget (B10).
- "Missing confirmation dialog before delete is a defect" — pure intent guess.
- "Text differs from last run ⇒ defect" — that's AD19 *detection*; adjudication is Tier B/C.

---

## 4. The classic heuristics, spelled out and correctly attributed

### 4.1 HICCUPPS → FEW HICCUPPS (James Bach, Michael Bolton)

James Bach originated the list; Michael Bolton published the **HICCUPPS** mnemonic in *Testing Without a Map* (Better Software, January 2005), and Bolton & Bach later extended it to **FEW HICCUPPS**. Every item is a *consistency* claim.

**Original HICCUPPS** ([Bolton 2005, PDF](https://www.developsense.com/articles/2005-01-TestingWithoutAMap.pdf)):

| | Heuristic | Bolton's framing |
|---|---|---|
| **H** | History | "The feature's or function's current behavior should be consistent with its past behavior" |
| **I** | Image | "consistent with an image that the development organization wants to project" |
| **C** | Comparable products | other products serve as rough standards for comparison |
| **C** | Claims | "should behave the way some document, artifact, or person says it should" |
| **U** | Users' expectations | "consistent with our understanding of what users want" |
| **P** | Product | "the behavior of a given function should be consistent with the behavior of comparable functions" (within the same product) |
| **P** | Purpose | "consistent with its apparent purpose" |
| **S** | Statutes | "in compliance with legal or regulatory requirements" |

**Later additions → FEW HICCUPPS** ([Bolton, *FEW HICCUPPS*, DevelopSense, 2012](https://developsense.com/blog/2012/07/few-hiccupps)):

| | Heuristic | Framing |
|---|---|---|
| **F** | Familiarity | "We expect the system to be **inconsistent** with patterns of familiar problems" (note the inversion) |
| **E** | Explainability | "understandable to the degree that we can articulately explain its behaviour" |
| **W** | World | "consistent with things that we know about or can observe in the world" |

Also in the 2012 formulation: *Users' Desires* replaces "User Expectations", and *Statutes & Standards* generalises *Statutes*.

**Mapping to this taxonomy — which HICCUPPS letters are mechanisable:**

| Letter | Mechanisable? | How |
|---|---|---|
| History | **Yes (derived)** | AD19 baseline diffing |
| Product (self-consistency) | **Yes (derived)** | AD7 client-vs-server; cross-page consistency of the same entity |
| World | **Partly (implicit)** | Platform rules the browser already knows: HTML validity (A12), UTF-8 (A14), HTTP semantics (AD5/AD6) |
| Explainability | **Partly** | A11 (`[object Object]` is literally inexplicable output) |
| Claims | **Tier B** | Only if the claim is machine-readable (OpenAPI, JSON Schema, docs) |
| Statutes & Standards | **Tier B** | Only against a named standard |
| Familiarity | **Partly** | This taxonomy *is* the familiar-problem catalogue |
| Comparable products, Image, Users' Desires, Purpose | **No — Tier C** | Human judgement by definition |

### 4.2 Elisabeth Hendrickson, James Lyndsay, Dale Emery — Test Heuristics Cheat Sheet

Source: the original **v1 PDF**, *Test Heuristics Cheat Sheet — Data Type Attacks & Web Tests*, © 2006 Quality Tree Software, Inc., credited on the sheet itself to "Elisabeth Hendrickson, James Lyndsay, and Dale Emery." Verified copy: [mlukjanska/testing-cheatsheet](https://github.com/mlukjanska/testing-cheatsheet/blob/master/Heuristics/testheuristicscheatsheetv1.pdf); index page at [BBST Courses](https://bbst.courses/elisabeth-hendrickson-james-lyndsay-and-dale-emery-test-heuristics-cheat-sheet/). The original host `testobsessed.com` no longer serves it.

> **Correction on the brief:** there is **no section called "Nasty Little Traps"** in this cheat sheet, and I could find no source attributing that phrase to Hendrickson. Dropping the claim rather than inventing a citation.

**Data Type Attacks — verbatim:**

- **Paths/Files:** Long Name (>255 chars) · Special Characters in Name (`space * ? / \ | < > , . ( ) [ ] { } ; : ' " ! @ # $ % ^ &`) · Non-Existent · Already Exists · No Space · Minimal Space · Write-Protected · Unavailable · Locked · On Remote Machine · Corrupted
- **Time and Date:** Timeouts · Time Difference between Machines · Crossing Time Zones · Leap Days · Always Invalid Days (Feb 30, Sept 31) · Feb 29 in Non-Leap Years · Different Formats (June 5, 2001; 06/05/2001; 06/05/01; 06-05-01; 6/5/2001 12:34) · Daylight Savings Changeover · Reset Clock Backward or Forward
- **Numbers:** 0 · 32768 (2¹⁵) · 32769 · 65536 (2¹⁶) · 65537 · 2147483648 (2³¹) · 2147483649 · 4294967296 (2³²) · 4294967297 · Scientific Notation (1E-16) · Negative · Floating Point/Decimal (0.0001) · With Commas (1,234,567) · European Style (1.234.567,89) · **All the Above in Calculations**
- **Strings:** Long (255, 256, 257, 1000, 1024, 2000, 2048 or more chars) · Accented Chars (`àáâãäåçèéêëìíîðñòôõöö`) · Asian Chars · Common Delimiters and Special Characters (`" ' \` | / \ , ; : & < > ^ * ? Tab`) · Leave Blank · Single Space · Multiple Spaces · Leading Spaces · End-of-Line Characters (`^M`) · SQL Injection (`' select * from customer`) · **With All Actions (Entering, Searching, Updating, etc.)**
- **General:** Violates Domain-Specific Rules (an ip address of 999.999.999.999, an email address with no "@", an age of -1) · Violates Uniqueness Constraint

**Web Tests — verbatim:**

- **Navigation:** Back (watch for 'Expired' messages and double-posted transactions) · Refresh · Bookmark the URL · Select Bookmark when Logged Out · Hack the URL (change/remove parameters) · Multiple Browser Instances Open
- **Input:** HTML/JavaScript Injection · Check Max Length Defined on Text Inputs · > 5000 Chars in TextAreas
- **Syntax:** HTML Syntax Checker (`validator.w3.org`) · CSS Syntax Checker (`jigsaw.w3.org/css-validator`)
- **Preferences:** Javascript Off · Cookies Off · Security High · Resize Browser Window · Change Font Size

**Heuristics — verbatim names and definitions:** Variable Analysis · Touch Points · **Boundaries** (Approaching the Boundary, At the Boundary) · **Goldilocks** (Too Big, Too Small, Just Right) · **CRUD** (Create, Read, Update, Delete) · **Follow the Data** ("Enter → Search → Report → Export → Import → Update → View") · Configurations · Interruptions (Log Off, Shut Down, Reboot, Kill Process, Disconnect, Hibernate, Timeout, Cancel) · Starvation (CPU, Memory, Network, Disk at max) · **Position** (Beginning, Middle, End) · **Selection** (Some, None, All) · **Count** (0, 1, Many) · Multi-User · Flood · **Dependencies** ("has a" relationships; apply CRUD/Count/Position/Selection) · Constraints · Input Method (Typing, Copy/Paste, Import, Drag/Drop, GUI v. API) · **Sequences** (Vary Order of Operations, Undo/Redo, Reverse, Combine, Invert, Simultaneous) · Sorting (Alpha v. Numeric; Across Multiple Pages) · State Analysis · Map Making · Users & Scenarios.

**Frameworks:** Judgment — *Inconsistencies, Absences, and Extras* w.r.t. Internal / External-Specific / External-Cultural reference points (James Lyndsay, Workroom Productions) · Observations — Input/Output/Linkage (Lyndsay) · Flow — Input/Processing/Output · Requirements — Users/Functions/Attributes/Constraints (Gause & Weinberg, *Exploring Requirements*) · Nouns & Verbs · Deming's Cycle.

*Generator note:* the Data Type Attacks and the Boundaries/Count/Position/Selection/Sequences heuristics are directly compilable into **input-generation strategies**; the resulting oracle is almost always AD1–AD3 (round-trip) plus the A-I battery.

### 4.3 James Whittaker — software attacks

Whittaker's contribution is the *fault-model-driven attack*: each attack states when to apply it, what fault model makes it work, how to tell if it exposed a failure, and how to run it.

- ***How to Break Software: A Practical Guide to Testing*** (Whittaker, 2002) organises attacks around a fault model of user and system interaction: roughly **17 user-interface attacks** (inputs and outputs) and **6 system-interface attacks** (file system, media, permissions, corrupted files). Structure per attack: name → when to apply → underlying fault model → how to detect failure → how to conduct it. ([review by Michael Larsen, TESTHEAD](https://www.mkltesthead.com/2010/05/wednesday-book-review-how-to-break.html))
  **Honesty note:** I could not obtain a primary, verifiable enumeration of the individual attack names from an accessible source — the book's per-attack headings are not in any freely available TOC I found. Rather than reconstruct them from memory, I've left them unenumerated. The *categories* above are sourced; the individual names are not.
- ***How to Break Web Software*** (Andrews & Whittaker, Addison-Wesley 2006) is the web-specific successor. Verified chapter structure ([InformIT](https://www.informit.com/store/how-to-break-web-software-functional-and-security-testing-9780321369444), [O'Reilly](https://www.oreilly.com/library/view/how-to-break/9780321657497/)): 1 The Web Is Different · 2 Gathering Information on the Target · 3 Attacking the Client · 4 **State-Based Attacks** · 5 **Attacking User-Supplied Input Data** · 6 Language-Based Attacks · 7 Attacking the Server · 8 Authentication · 9 Privacy · 10 Web Services · App. A Fifty Years of Software: Key Principles for Quality · App. B Flowershop Bugs · App. C Tools.
  Chapters **4 and 5 are the functional (non-security) core** relevant to v1 and map directly onto AD4–AD7 and AD12–AD15 above; chapters 6–9 are the security material this project defers.
- ***How to Break Software Security*** (Whittaker & Thompson) — the 19-attack list *is* publicly verifiable ([Security Innovation whitepaper, PDF](https://web.securityinnovation.com/hs-fs/hub/49125/file-14368811-pdf/whitepapers/19_attacks_for_breaking_applications.pdf)), grouped as **Attacking Software Dependencies** (block libraries; manipulate registry; corrupt files; replace files; low memory/disk/network), **Breaking Security Through the User Interface** (overflow input buffers; examine all switches and options; explore escape characters, character sets, and commands), **Attacking Design** (default/test accounts; unprotected test APIs; connect to all ports; fake the source of data; loop conditions in interpreted input; alternate routes to the same task; force the system to reset values), **Attacking Implementation** (time-of-check/time-of-use; same-name-higher-classification files; **force all error messages**; temporary files with sensitive content). Two of these are functional and in scope for v1: *force all error messages* (drives A-I coverage of error paths) and *use alternate routes to accomplish the same task* (drives AD1/AD7 — the API route and the UI route must agree).

### 4.4 James Bach — Heuristic Test Strategy Model (test-idea generation)

The HTSM is the best-known answer to "coverage of quality criteria" with named, concrete dimensions rather than abstract advice. ([HTSM PDF, DevelopSense mirror](https://www.developsense.com/resource/htsm.pdf); canonical home: [Satisfice](https://www.satisfice.com/download/heuristic-test-strategy-model), [Rapid Software Testing](https://rapid-software-testing.com/heuristic-test-strategy-model/))

**Quality Criteria:** Capability ("Can it perform the required functions?") · Reliability ("Will it work well and resist failure in all required situations?" — robustness, error handling, data integrity, safety) · Usability · Charisma · Security · Scalability · Compatibility · Performance · Installability · Development (supportability, testability, maintainability, portability, localizability).

**Product Elements:** **Structure** (code, hardware, services, non-executable files, collateral) · **Function** (multi-user, calculation, time-related, security, transformations, startup/shutdown, multimedia, error handling, interactions, testability) · **Data** (input/output, preset, persistent, interdependent, sequences/combinations, cardinality, big/little, invalid/noise, lifecycle) · **Interfaces** (UI, system, API/SDK, import/export) · **Platform** · **Operations** (users, environment, common use, disfavored use, extreme use) · **Time** (input/output timing, fast/slow, changing rates, concurrency).

**General Test Techniques:** Function Testing ("Test what it can do") · Claims Testing ("Challenge every claim") · Domain Testing ("Partition the data") · User Testing · Stress Testing ("Overwhelm the product") · Risk Testing ("Imagine a problem, then look for it") · Flow Testing ("Do one thing after another") · Tool-Supported Testing · Scenario Testing.

*Generator note:* **Reliability**, **Capability**, and the **Data** / **Time** product elements are where Tier-A checks land. **Charisma** and **Usability** are entirely Tier C. Use Product Elements as the **crawler's enumeration axis** and Quality Criteria as the **triage label** on each finding.

### 4.5 Defect taxonomies (the classification side)

- **Kaner, Falk & Nguyen, *Testing Computer Software* (2nd ed.), Appendix: "Common Software Errors"** — the single densest catalogue of concrete failure modes in the literature, ~400 named errors in 12 top-level groups: **1 User Interface Errors** (Functionality; Communication; Display bugs; Display layout; Command Structure and Entry — Inconsistencies / Time-wasters / Menus / Command lines / Inappropriate use of the keyboard; Missing Commands — State transitions / Disaster prevention / Error handling by the user / Miscellaneous nuisances; Program Rigidity — User tailorability / Who's in control; Performance; Output) · **2 Error Handling** (Error Prevention, Error Detection, Error Recovery) · **3 Boundary-Related Errors** (numeric, equality-as-boundary, numerosity, space, time, loops, memory, data structures, hardware, **invisible boundaries**) · **4 Calculation Errors** (outdated constants, wrong order of operators, overflow/underflow, truncation and roundoff, wrong formula, incorrect approximation) · **5 Initial and Later States** · **6 Control Flow Errors** (program runs amok, interrupts, program stops, loops, IF/THEN/ELSE, multiple cases) · **7 Errors in Handling or Interpreting Data** (passing data between routines, data boundaries, messaging problems, data storage corruption) · **8 Race Conditions** · **9 Load Conditions** · **10 Hardware** · **11 Source, Version and ID Control** · **12 Testing Errors**. ([full appendix PDF, BBST Courses](https://bbst.courses/wp-content/uploads/2023/06/Kaner_Common_Software_Errors.pdf))
  For this project, groups **2, 3, 4, 7 and 8** are the direct source of Tier-A/B test ideas; group 1 is overwhelmingly Tier C; groups 10–12 are out of scope.
- **Kaner & Vijayaraghavan, *Bug Taxonomies: Use Them to Generate Better Tests*** — the methodological argument for exactly what this document is: a taxonomy used *forward*, as a test-idea generator, not backward as a post-hoc classification. Their experiment found a taxonomy raised both the quantity and quality of generated test ideas versus unstructured brainstorming. They also summarise **Beizer's** taxonomy (from *Software Testing Techniques*, 2nd ed.) as partitioning bugs by phase — design, implementation/coding, maintenance — and present an e-commerce taxonomy with categories including navigation failures, calculation/computation errors, internationalizability, scalability, third-party software failure, and network failures. ([Kaner & Vijayaraghavan, PDF](https://kaner.com/pdfs/BugTaxonomies.pdf))
  *Caveat:* I could not verify Beizer's detailed four-digit category scheme against an accessible primary source, so I don't reproduce it.
- **Orthogonal Defect Classification (ODC), IBM — Chillarege et al.** ODC is a *classification* scheme for process feedback, not a test-idea generator, but its **Trigger** dimension is directly useful: triggers are "what surfaced the defect", which is essentially a list of test strategies. ODC v5.2 ([IBM PDF](https://s3.us.cloud-object-storage.appdomain.cloud/res-files/70-ODC-5-2.pdf); [Wikipedia overview](https://en.wikipedia.org/wiki/Orthogonal_defect_classification); [Chillarege Inc.](https://www.chillarege.com/articles/odc-concept.html)):
  - **Defect Types:** Assignment/Initialization · Checking · Algorithm/Method · Function/Class/Object · **Timing/Serialization** · Interface/O-O Messages · Relationship
  - **Qualifiers:** Missing · Incorrect · Extraneous
  - **Function-test Triggers:** Test Coverage · **Test Variation** · **Test Sequencing** · **Test Interaction**
  - **System-test Triggers:** Workload/Stress · Recovery/Exception · Startup/Restart · Hardware Configuration · Software Configuration · Blocked Test
  - **Impact:** Installability, Integrity/Security, Performance, Maintenance, Serviceability, Migration, Documentation, Usability, Standards, Reliability, Requirements, Accessibility, Capability

  *Generator note:* ODC's four function-test triggers are a clean **planning axis** for a generator. *Test Coverage* = hit each function once (drives the A-I battery). *Test Variation* = vary the data (drives Hendrickson's data attacks + AD1–AD3). *Test Sequencing* = vary the order (drives AD4–AD6, AD15). *Test Interaction* = combine features (drives AD14, AD16). Tagging each generated test with its ODC trigger gives a defensible coverage story without pretending to "coverage" of the input space.

### 4.6 Invariant-based automated web testing (the closest prior art)

Mesbah & van Deursen's **ATUSA** is the direct academic ancestor of what this project is building: crawl an AJAX app to infer a state-flow graph, then apply **invariants as oracles** at each state and transition. The named generic invariant families are **DOM validity, error messages (in the DOM), discoverability, and back-button compatibility**, plus pluggable application-specific state validators.

- Mesbah & van Deursen, *Invariant-Based Automatic Testing of AJAX User Interfaces*, ICSE 2009 — [IEEE](https://ieeexplore.ieee.org/abstract/document/5070522/)
- Mesbah, van Deursen & Roest, *Invariant-Based Automatic Testing of Modern Web Applications*, IEEE TSE — [TU Delft Repository](https://repository.tudelft.nl/record/uuid:00cf205d-2313-42c0-bc7c-577de132ff7c)
- Mesbah, van Deursen & Lenselink, *Crawling Ajax-Based Web Applications through Dynamic Analysis of User Interface State Changes*, ACM TWEB 6(1), 2012 — [PDF](https://people.ece.ubc.ca/amesbah/resources/papers/tweb-final-old.pdf); [ACM](https://dl.acm.org/doi/10.1145/2109205.2109208)
- van Deursen & Mesbah, *Crawl-based analysis of web applications: Prospects and challenges*, SCP 2015 — [ScienceDirect](https://www.sciencedirect.com/science/article/pii/S0167642314003815)

The practical lesson: **state equivalence** (how you decide two DOMs are "the same state") is the hard engineering problem and the main source of false positives in AD4/AD12/AD19. Crawljax uses a similarity threshold; a generator will need an explicit, tunable normalisation (strip timestamps, session tokens, animation classes, autogenerated ids) before any state hash is trustworthy.

---

## 5. Using this as a generator template

### 5.1 Plan skeleton per crawled state

1. **Always-on ambient battery (A1–A15).** Attach the listeners once per context; every action inherits them. Cost is near zero; coverage is total.
2. **Per-form:** enumerate fields → apply Hendrickson data attacks by inferred type → oracle = AD1/AD2/AD3 round-trip + AD7 client/server agreement + ambient battery.
3. **Per-list/table:** AD8 pagination, AD9 sorting, AD10/AD11 filtering, AD18 count boundaries.
4. **Per-navigation edge:** AD4 back, AD12 deep-link, AD5 reload.
5. **Per-mutating action:** AD5 reload-idempotency, AD6 double-submit, AD16 concurrency, AD14 cross-context isolation.
6. **Per-auth boundary:** AD13, AD15 (and B4 once a role matrix is declared).
7. **Cross-run:** AD17 repeat-N determinism, AD19 baseline diff.

### 5.2 Two rules that keep the output trustworthy

- **Never emit a Tier-C verdict.** Emit a Tier-C *question* with the state and screenshot attached, and label it as such.
- **Every Tier-A finding must carry its oracle in the report.** "Failed: `pageerror` fired — `TypeError: Cannot read properties of undefined`" is actionable. "Failed: page looks wrong" is not. Barr et al.'s partiality means a finding without its oracle is unfalsifiable.

### 5.3 Expected yield, honestly

Tier A is where an unattended generator earns its keep and where the false-positive rate can be driven near zero. Tier B multiplies the yield but costs one human conversation per app. Tier C is the majority of *user-perceived* quality (HTSM's Usability and Charisma, most of Kaner's Group 1) and this tool will not find any of it. Say so in the product copy.

### 5.4 Deferred

Security/OWASP-class defects (injection, XSS, CSRF, authz bypass, session fixation) are **deferred from v1**; note only that Whittaker & Thompson's 19 attacks and *How to Break Web Software* chs. 6–9 are the entry points when that scope opens, and that AD7 and B4 already sit adjacent to it.

---

## 6. Sources

**Oracles & the oracle problem**
- Barr, Harman, McMinn, Shahbaz, Yoo — *The Oracle Problem in Software Testing: A Survey*, IEEE TSE 41(5), 2015. https://eecs481.org/readings/testoracles.pdf · https://ieeexplore.ieee.org/document/6963470/
- Bolton — *Testing Without a Map*, Better Software, Jan 2005 (HICCUPPS). https://www.developsense.com/articles/2005-01-TestingWithoutAMap.pdf · https://www.stickyminds.com/better-software-magazine/testing-without-map
- Bolton — *FEW HICCUPPS*, DevelopSense, 2012. https://developsense.com/blog/2012/07/few-hiccupps
- Association for Software Testing — *Heuristics & Oracles*. https://associationforsoftwaretesting.org/2016/04/12/heuristics-oracles/

**Heuristics & test-idea generation**
- Hendrickson, Lyndsay, Emery — *Test Heuristics Cheat Sheet* v1, © 2006 Quality Tree Software. https://github.com/mlukjanska/testing-cheatsheet/blob/master/Heuristics/testheuristicscheatsheetv1.pdf · index: https://bbst.courses/elisabeth-hendrickson-james-lyndsay-and-dale-emery-test-heuristics-cheat-sheet/
- Bach — *Heuristic Test Strategy Model* (v5.x). https://www.developsense.com/resource/htsm.pdf · https://www.satisfice.com/download/heuristic-test-strategy-model · https://rapid-software-testing.com/heuristic-test-strategy-model/
- Ministry of Testing — modernised community cheat sheet (derivative, not the original). https://www.ministryoftesting.com/articles/test-heuristics-cheat-sheet

**Attacks**
- Andrews & Whittaker — *How to Break Web Software*, Addison-Wesley 2006. TOC: https://www.informit.com/store/how-to-break-web-software-functional-and-security-testing-9780321369444 · https://www.oreilly.com/library/view/how-to-break/9780321657497/
- Whittaker — *How to Break Software: A Practical Guide to Testing*, 2002. Structure via review: https://www.mkltesthead.com/2010/05/wednesday-book-review-how-to-break.html
- Whittaker & Thompson — *19 Attacks for Breaking Applications* (excerpt from *How to Break Software Security*), Security Innovation. https://web.securityinnovation.com/hs-fs/hub/49125/file-14368811-pdf/whitepapers/19_attacks_for_breaking_applications.pdf

**Defect taxonomies**
- Kaner, Falk, Nguyen — *Testing Computer Software*, Appendix: Common Software Errors. https://bbst.courses/wp-content/uploads/2023/06/Kaner_Common_Software_Errors.pdf
- Kaner & Vijayaraghavan — *Bug Taxonomies: Use Them to Generate Better Tests*. https://kaner.com/pdfs/BugTaxonomies.pdf
- IBM — *Orthogonal Defect Classification v5.2 for Software Design and Code*. https://s3.us.cloud-object-storage.appdomain.cloud/res-files/70-ODC-5-2.pdf · https://www.chillarege.com/articles/odc-concept.html · https://en.wikipedia.org/wiki/Orthogonal_defect_classification

**Invariant / metamorphic / automated web testing**
- Mesbah & van Deursen — *Invariant-Based Automatic Testing of AJAX User Interfaces*, ICSE 2009. https://ieeexplore.ieee.org/abstract/document/5070522/
- Mesbah, van Deursen, Roest — *Invariant-Based Automatic Testing of Modern Web Applications*, IEEE TSE. https://repository.tudelft.nl/record/uuid:00cf205d-2313-42c0-bc7c-577de132ff7c
- Mesbah, van Deursen, Lenselink — *Crawling Ajax-Based Web Applications…*, ACM TWEB 6(1), 2012. https://people.ece.ubc.ca/amesbah/resources/papers/tweb-final-old.pdf
- van Deursen & Mesbah — *Crawl-based analysis of web applications*, SCP 2015. https://www.sciencedirect.com/science/article/pii/S0167642314003815
- Segura, Fraser, Sánchez, Ruiz-Cortés — *A Survey on Metamorphic Testing*, IEEE TSE 42(9), 2016. https://eprints.whiterose.ac.uk/id/eprint/110335/1/segura16-tse.pdf
- *An Empirical Study of Web Flaky Tests: Understanding and Unveiling DOM Event Interaction Challenges*, ICSE 2025. https://orbilu.uni.lu/handle/10993/65305 · https://ieeexplore.ieee.org/document/10989030/
- *An Empirical Study of Flaky Tests in JavaScript*, 2022. https://arxiv.org/abs/2207.01047

**Platform / mechanical-check references**
- Playwright — Page events (`console`, `pageerror`, `crash`, `dialog`, `request`, `requestfailed`, `response`, …). https://playwright.dev/docs/api/class-page
- MDN — *Mixed content*. https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content
- W3C Link Checker. https://github.com/w3c/link-checker · fragment checking: https://github.com/w3c/node-linkchecker
- W3C Markup Validator. https://validator.w3.org/
- W3C i18n Checker & i18n Tests. https://validator.w3.org/i18n-checker/about · https://www.w3.org/International/i18n-tests/
- RFC 9110 — *HTTP Semantics* (safe & idempotent methods). https://datatracker.ietf.org/doc/html/rfc9110
- Post/Redirect/Get pattern. https://en.wikipedia.org/wiki/Post/Redirect/Get

**Claims dropped for lack of a source**
- "Nasty Little Traps" as a Hendrickson section/list — no source found; not included.
- Beizer's detailed numeric bug-taxonomy categories — only the phase-level summary in Kaner & Vijayaraghavan could be verified; the fine-grained scheme is not reproduced.
- Individual attack names from *How to Break Software* / *How to Break Web Software* — chapter- and category-level structure verified; per-attack headings not obtainable from an accessible primary source, so not enumerated.
