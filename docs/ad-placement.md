# Advertising and embeds: what correct placement looks like

The standard prompt 07 judges against, and the reasoning behind the one thing the
health battery asserts on mechanically.

Most of this is not novel. It is the intersection of the Coalition for Better
Ads' research into which formats users actually leave a site over, Google's
Cumulative Layout Shift metric, and the IAB's slot-sizing guidance. What matters
for this tool is which parts are **measurable** and which are matters of taste.

---

## The one hard rule

> **An advertisement must never sit on top of text, links, buttons or form
> fields.**

This is the only one the tool fails a build on, and it is the only one that
deserves to be, because it is not an opinion. `document.elementFromPoint(x, y)`
is the browser's own hit-testing: it answers "what would receive a click here".
If the answer at a link's centre is a cross-origin iframe, the user cannot click
that link. No specification is required to know that is wrong.

Everything below is real guidance, but it is judgement, and the tool reports it
rather than failing on it.

---

## Reserve the space before the ad arrives

An ad slot with no dimensions is zero pixels tall until the creative loads, and
then it is 250 pixels tall. Everything below it jumps. A user who was reaching
for a link clicks an advertisement instead — which is why this is a revenue
incentive as well as a defect, and why it survives so long in the wild.

The fix is to give the container the slot's height in CSS before anything loads.
[Cumulative Layout Shift](https://web.dev/articles/cls) is the metric; the
crawler already records `clsScore` per page, and anything above **0.1** means
content moved under the user.

Where the size is genuinely variable, reserve the **smallest** size the slot can
return and let it grow downward, not upward.

## Do not interleave ads into a reading column

An ad dropped between paragraph three and paragraph four interrupts the thing the
user came for. Between distinct sections is fine; mid-article is not. The
Coalition for Better Ads' work is largely a catalogue of formats users leave
over, and the mid-content interruptions rank worst.

Ads belong in a rail, a header, or a footer — regions the eye can learn to skip.

## Make ads visually separable from content

If an ad uses the site's own type and colours, users click it believing it is
navigation, and then trust the site less. A border, a background change, or a
plain "Advertisement" label costs nothing. This is also why an ad styled to look
like a table row or a search result is the single most damaging placement
available.

## Nothing sticky or full-screen without a working dismiss

A sticky footer ad that covers the last row of a table on a short viewport is the
same defect as an ad covering a link — it is just intermittent, which makes it
harder to find. If a unit is sticky, it needs a dismiss control that is:

- visible without hovering,
- large enough to hit on a touch screen,
- and actually dismisses, rather than opening the ad.

Interstitials that cover the page immediately on arrival are the format users
report as worst, consistently, across every study of the question.

## Collapse empty slots

An unfilled slot that keeps its reserved height leaves a large blank rectangle,
and users read that as a broken page rather than an absent advertiser. Collapse
the container when no creative returns.

This is worth distinguishing from a genuine layout hole when reviewing
screenshots: a faint patterned rectangle is almost always an unfilled slot, which
is a much milder problem than a missing section.

## Do not require horizontal scrolling

A 970px creative in a 768px column produces a horizontal scrollbar for the whole
document. Serve a size that fits the breakpoint, or let the slot clip.

The tool reports viewport overflow rather than asserting on it, because the
supported viewport is a decision somebody has to make — but once the project's
viewport is configured, overflow past it is measurable.

## Cap third-party weight

Every ad network script is a script that can throw, and its errors appear in the
console indistinguishable from the site's own. This is exactly why the health
battery separates same-origin from third-party failures: on demoqa, **47 of 49
pages carry console errors and every one of them is Google's**. A site whose
console is permanently full of somebody else's exceptions has lost the console as
a diagnostic tool.

---

## What the tool does with each of these

| Expectation | How it is handled |
|---|---|
| Never covers text, links, buttons, fields | **Asserted.** `elementFromPoint`, cross-origin coverer. Fails the run. |
| Space reserved before load | Reported. `clsScore` is recorded per page; > 0.1 is worth a look. |
| Not interleaved into reading content | Reported by the vision stage. Judgement. |
| Visually separable from content | Reported by the vision stage. Judgement. |
| Sticky units have a working dismiss | Not detected. Needs interaction, not a screenshot. |
| Empty slots collapse | Reported by the vision stage as an observation. |
| No horizontal scrolling | Reported. Measured against the configured viewport. |
| Third-party console weight | Recorded as an annotation on every page. Never asserted. |

---

## Sources

- [Coalition for Better Ads — Better Ads Standards](https://www.betterads.org/standards/)
- [web.dev — Cumulative Layout Shift](https://web.dev/articles/cls)
- [web.dev — Optimize CLS](https://web.dev/articles/optimize-cls)
- [MDN — `Document.elementFromPoint()`](https://developer.mozilla.org/en-US/docs/Web/API/Document/elementFromPoint)
- [IAB — New Ad Portfolio](https://www.iab.com/newadportfolio/)
