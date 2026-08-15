import { dangerousByName } from '../crawler/interact.js';
import type { PageNode, TestCase } from '../types/index.js';

/**
 * The Tier-A battery: defects that are wrong without anybody having to say so.
 *
 * The testing literature calls these *implicit oracles* — the ones that need no
 * specification, no domain knowledge and no human declaration, because "broken"
 * is self-evident. An uncaught exception is a defect on any site, in any domain,
 * under any requirements. Barr et al. (IEEE TSE 41(5), 2015) separate these from
 * *specified* oracles (need a spec) and *derived* oracles (need a reference), and
 * the separation is the whole reason this module exists: a generator with no spec
 * has implicit oracles available and very little else, so it should exhaust them
 * completely rather than sample them and then start guessing.
 *
 * Everything here is rendered deterministically, never by a model. The failure
 * that motivated it: an LLM asked to write "a test that the page loads without
 * errors" produced a spec asserting a link was visible, which passed green on a
 * page the crawl had already caught throwing two `pageerror`s. The model wrote
 * something plausible instead of something true. Boilerplate this exact does not
 * need judgement, and inviting judgement is how the assertion goes wrong.
 *
 * ## Why the same-origin filter is not a cop-out
 *
 * Real sites embed advertising, analytics and chat widgets that throw, 404 and
 * fail constantly. Those are somebody else's defects. A battery that fails on
 * them is a battery whose failures nobody reads, and an alarm nobody reads is
 * worse than no alarm. So third-party noise is *collected and annotated* —
 * visible to anyone who looks — but only same-origin failures are asserted on.
 *
 * ## What is deliberately not asserted
 *
 * Native dialogs are dismissed and reported, never asserted on. A dialog is only
 * a defect if it fired somewhere it was not meant to, and a plain navigation test
 * has no way to know where that is. Asserting on it would be a judgement wearing
 * an implicit oracle's clothes, which is the single most expensive thing this
 * tool can emit.
 *
 * ## Shape of the output
 *
 * One support module ({@link renderHealthSupport}), emitted once, holds all the
 * plumbing. Each page then gets about fifteen lines. Inlining the listeners into
 * every page produced 281kB of near-identical code for a forty-page site, which
 * nobody would read and nobody could maintain.
 */

/** Where the shared helper lands, relative to the project directory. */
export const HEALTH_SUPPORT_PATH = 'tests/support/health.ts';

/** Path to navigate to, relative to the config `baseURL`. */
function pathOf(page: PageNode): string {
  try {
    const url = new URL(page.url);
    return `${url.pathname}${url.search}`;
  } catch {
    return page.routePattern;
  }
}

/** Scheme + host of the page under test, used to tell "us" from "them". */
function originOf(page: PageNode): string {
  try {
    return new URL(page.url).origin;
  } catch {
    return '';
  }
}

function literal(value: string): string {
  return JSON.stringify(value);
}

/** One-line, whitespace-collapsed, clipped — for embedding in a comment. */
function comment(text: string, max = 160): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}...`;
}

/**
 * The shared support module, written once per project.
 *
 * Not wrapped in generated-code markers: it is regenerated wholesale and has no
 * per-page content, so there is nothing in it a person would hand-edit.
 */
export function renderHealthSupport(): string {
  return `/**
 * Health battery — shared plumbing.
 *
 * GENERATED. Regenerated wholesale on every run; do not hand-edit.
 *
 * Every check in this file is an *implicit oracle*: something that is wrong
 * without reference to any specification. An uncaught exception is a defect on
 * any page of any site. A request that 404s is a defect regardless of what the
 * feature was meant to do. Because they need no requirements, they can be
 * applied to every page automatically — which is exactly what happens.
 *
 * All assertions are soft. These oracles are independent, so a page with five
 * defects should report five, not report one and hide the rest behind it.
 */
import { expect, type Page, type Response, type TestInfo } from '@playwright/test';

/**
 * Console errors that are not defects, whatever their origin.
 *
 * Kept deliberately short, and each entry has to earn its place — an ignore list
 * is where a health check goes to die. Add to it only when the message is
 * *definitionally* not a failure, never because a failure is inconvenient.
 */
const CONSOLE_IGNORE: readonly RegExp[] = [
  // A Content-Security-Policy in Report-Only mode is, by the spec's own
  // definition, not enforced — the site is collecting data on a policy it has
  // not switched on. Failing a test on a violation the site deliberately chose
  // not to block is asserting against the author's stated intent.
  /^\\[Report Only\\]/,
];

export interface HealthWatcher {
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: string[];
  serverErrors: string[];
  mixedContent: string[];
  dialogs: string[];
  /** Third-party breakage. Recorded so it is visible, never asserted on. */
  thirdParty: string[];
}

/**
 * Attach listeners. Must be called *before* \`goto\` — an error thrown during
 * load is invisible to a listener attached afterwards, which is the commonest
 * way a health check quietly passes on a broken page.
 */
export function watchHealth(page: Page, origin: string): HealthWatcher {
  const w: HealthWatcher = {
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    serverErrors: [],
    mixedContent: [],
    dialogs: [],
    thirdParty: [],
  };
  const secure = origin.startsWith('https://');
  const mine = (url: string): boolean => url.startsWith(origin);

  page.on('pageerror', (error) => {
    w.pageErrors.push(\`\${error.name}: \${error.message}\`);
  });

  page.on('console', (message) => {
    // Warnings are routine — deprecation notices, dev-mode chatter. Only errors.
    if (message.type() !== 'error') return;
    const text = message.text();
    if (CONSOLE_IGNORE.some((pattern) => pattern.test(text))) return;
    const from = message.location().url;
    // No source URL means the document itself, so treat it as ours.
    const ours = from === undefined || from === '' || mine(from);
    (ours ? w.consoleErrors : w.thirdParty).push(\`\${text} (\${from})\`);
  });

  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? 'unknown';
    // Aborted usually means navigation cancelled in-flight work, not a failure.
    if (reason.includes('ERR_ABORTED')) return;
    const line = \`\${request.url()} — \${reason}\`;
    (mine(request.url()) ? w.failedRequests : w.thirdParty).push(line);
  });

  page.on('response', (response) => {
    if (response.status() < 400) return;
    const line = \`\${response.status()} \${response.url()}\`;
    (mine(response.url()) ? w.serverErrors : w.thirdParty).push(line);
  });

  page.on('request', (request) => {
    // An https document pulling http subresources: browsers block scripts,
    // stylesheets and fetches outright, so features break with no visible cause.
    if (secure && request.url().startsWith('http://')) w.mixedContent.push(request.url());
  });

  // Dismissed so an unexpected dialog cannot deadlock the run. Reported, never
  // asserted on: whether a dialog belongs here is a judgement this cannot make.
  page.on('dialog', (dialog) => {
    w.dialogs.push(\`\${dialog.type()}: \${dialog.message()}\`);
    void dialog.dismiss();
  });

  return w;
}

/**
 * Best-effort settle.
 *
 * Ad and analytics iframes on real sites poll forever, so a hard networkidle
 * wait times out on pages that are perfectly healthy. Waiting is an optimisation
 * here, not a correctness requirement — the assertions run either way.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
}

/** Runtime health: did anything actually break while the page ran? */
export function expectHealthy(
  w: HealthWatcher,
  response: Response | null,
  where: string,
  testInfo: TestInfo,
): void {
  expect.soft(response?.status() ?? 0, \`navigation status for \${where}\`).toBeLessThan(400);
  expect.soft(w.pageErrors, \`uncaught JavaScript errors on \${where}\`).toEqual([]);
  expect.soft(w.consoleErrors, \`console errors on \${where}\`).toEqual([]);
  expect.soft(w.failedRequests, \`failed requests on \${where}\`).toEqual([]);
  expect.soft(w.serverErrors, \`error responses on \${where}\`).toEqual([]);
  expect.soft(w.mixedContent, \`mixed content on \${where}\`).toEqual([]);

  if (w.thirdParty.length > 0) {
    testInfo.annotations.push({
      type: 'third-party',
      description: \`seen but not asserted on: \${w.thirdParty.slice(0, 20).join(' | ')}\`,
    });
  }
  if (w.dialogs.length > 0) {
    testInfo.annotations.push({ type: 'dialog', description: w.dialogs.join(' | ') });
  }
}

/**
 * Layout: is the content the site rendered actually reachable?
 *
 * "Does this look right?" is a judgement and nothing here attempts it. "Is this
 * text sitting behind that text" is not a judgement — it is a measurement, and
 * \`document.elementFromPoint\` makes it exactly. That function is the browser's
 * own hit-testing: it answers "what would receive a click at this point". Ask it
 * at the centre of a thing, and if the answer is not that thing or part of it,
 * something is on top.
 *
 * Two passes, because the second finds what the first cannot.
 *
 * ## The initial pass
 *
 * {@link expectReachableContent} measures the page as it loads. This catches
 * advertisements over navigation and elements overlapping at rest.
 *
 * ## The expanded pass
 *
 * {@link expectReachableAfterExpanding} clicks the page's disclosure controls
 * and measures again in each state. This exists because collapsed markup lies:
 * an accordion whose labels fit while shut can overflow and land on top of its
 * own submenu the moment it opens, and no amount of looking at the closed page
 * reveals it. It is the same lesson this project keeps relearning — a defect in
 * a state nobody visited is a defect nobody finds.
 *
 * ## What is asserted, and what is merely reported
 *
 * Asserted, because neither is ever intentional:
 *
 * - a first-party control covered by a **cross-origin frame** — an advert over a
 *   link, which the browser's hit-testing says the user cannot click;
 * - **text rendered behind other text**, where the two runs are unrelated
 *   elements and the collision is substantial.
 *
 * Reported only: overlaps between the site's own boxes, clipped labels,
 * off-viewport content, tiny targets. A sticky header covering something
 * mid-scroll is usually a decision, and a tool that fails those teaches people
 * to stop reading its failures.
 */

/** What one scan of a page's layout turned up. */
export interface LayoutFindings {
  /** Interactive elements covered by a cross-origin frame. Asserted. */
  occludedByAd: string[];
  /** Text runs sitting behind unrelated text. Asserted. */
  textBehindText: string[];
  /**
   * Text runs sitting behind a \`position: fixed\` or \`position: sticky\`
   * element — a consent banner, a sticky header. Reported, not asserted, the
   * same treatment as \`occludedByOwnContent\`: the covered content is
   * dismissible in one click, so this is usually a decision rather than a
   * defect, and a check that fails on every consent-banner site teaches
   * people to stop reading its failures.
   */
  textBehindFixedOverlay: string[];
  /** Interactive elements covered by the site's own markup. Reported. */
  occludedByOwnContent: string[];
  overflowing: string[];
  clipped: string[];
  tinyTargets: string[];
}

const EMPTY_LAYOUT: LayoutFindings = {
  occludedByAd: [],
  textBehindText: [],
  textBehindFixedOverlay: [],
  occludedByOwnContent: [],
  overflowing: [],
  clipped: [],
  tinyTargets: [],
};

/**
 * Measure the page exactly as it stands right now.
 *
 * Everything runs inside one \`evaluate\` so the measurements are all taken
 * against a single, consistent layout. Measuring across several round trips
 * risks the page reflowing between them and producing a report of a state that
 * never existed.
 */
export async function scanLayout(page: Page): Promise<LayoutFindings> {
  return page.evaluate(() => {
    const INTERACTIVE =
      'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [tabindex]:not([tabindex="-1"])';

    /** A short, human-recognisable name for an element in a report. */
    const describe = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      const id = el.id === '' ? '' : \`#\${el.id}\`;
      const label = (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 40);
      return \`\${tag}\${id}\${label === '' ? '' : \` "\${label}"\`}\`;
    };

    const onScreen = (r: DOMRect): boolean =>
      r.width >= 1 && r.height >= 1 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;

    const centreOf = (r: DOMRect): { x: number; y: number } => ({
      x: Math.min(Math.max(r.left + r.width / 2, 1), window.innerWidth - 1),
      y: Math.min(Math.max(r.top + r.height / 2, 1), window.innerHeight - 1),
    });

    /** Same subtree — an ancestor or descendant is never "covering" anything. */
    const related = (a: Element, b: Element): boolean => a === b || a.contains(b) || b.contains(a);

    /**
     * Is this element an advertisement or another site's frame?
     *
     * A cross-origin iframe is the reliable signal — every ad network renders
     * into one. The class and id patterns are the well-known slot containers
     * that wrap them, matched on prefixes rather than substrings, because a
     * substring match on "ad" hits "address", "add" and "shadow".
     */
    const isForeign = (el: Element): boolean => {
      let node: Element | null = el;
      while (node !== null) {
        if (node.tagName === 'IFRAME') {
          const src = node.getAttribute('src') ?? '';
          if (src !== '' && !src.startsWith('/')) {
            try {
              if (new URL(src, location.href).origin !== location.origin) return true;
            } catch {
              /* unparseable src: not evidence either way */
            }
          }
        }
        if (/^(google_ads|div-gpt-ad|aswift_|adplus|carbonads)/.test(node.id)) return true;
        if (node.classList.contains('adsbygoogle')) return true;
        node = node.parentElement;
      }
      return false;
    };

    /** Rendered but invisible: excluded, because nothing can be "behind" it. */
    const invisible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || Number(style.opacity) < 0.1 || style.display === 'none') return true;
      // The screen-reader-only idiom. The element reports itself visible,
      // opaque and displayed; the paint is removed by a clip enclosing no
      // area. Nothing is drawn, so nothing can be behind it.
      //
      // \`inset(0)\` is deliberately NOT matched here: its numbers are all zero
      // and it clips nothing at all.
      const path = style.clipPath;
      if (/^(polygon|circle|ellipse)\\(/.test(path)) {
        const nums = path.match(/-?[\\d.]+/g);
        if (nums !== null && nums.every((n) => Number(n) === 0)) return true;
      }
      // The legacy property, still the most common form of the same trick.
      if (/^rect\\((0px[,\\s]+){3}0px\\)$/.test(style.clip.replace(/\\s+/g, ' '))) return true;
      return false;
    };

    /**
     * The part of a text run that is actually painted.
     *
     * A Range rect says where the glyphs *would* go. An ancestor with
     * \`overflow\` other than \`visible\` removes whatever falls outside its box
     * before anything reaches the screen, and what is never painted can be
     * neither behind nor in front of anything else.
     *
     * \`overflow: visible\` ancestors are left strictly alone. Text spilling out
     * of one of those really does render on top of its neighbours — that is
     * the defect this scan exists to catch, and clipping here would blind it.
     * Text lost to a clipping ancestor is not dropped from the report either;
     * it is what \`clipped\` already covers.
     *
     * Returns null when the run is clipped away entirely.
     */
    const paintedRect = (rect: DOMRect, from: Element): DOMRect | null => {
      let left = rect.left;
      let top = rect.top;
      let right = rect.right;
      let bottom = rect.bottom;
      for (let el: Element | null = from; el !== null; el = el.parentElement) {
        const style = getComputedStyle(el);
        // overflow-x and overflow-y are read separately. The shorthand collapses
        // to a two-token string ('visible hidden') the moment the two axes
        // differ, which never equals 'visible' even when one axis genuinely is
        // not clipping — common on horizontally-scrolling rows and on icon
        // buttons that clip only vertically.
        const clipsX = style.overflowX !== 'visible';
        const clipsY = style.overflowY !== 'visible';
        const hasClipPath = style.clipPath !== 'none';
        const hasLegacyClip = style.clip !== 'auto';
        if (!clipsX && !clipsY && !hasClipPath && !hasLegacyClip) continue;

        // CSS clips descendants at the padding edge, not the border edge that
        // getBoundingClientRect() returns — subtract the border so the clip
        // boundary matches what is actually painted.
        const box = el.getBoundingClientRect();
        const borderLeft = parseFloat(style.borderLeftWidth) || 0;
        const borderTop = parseFloat(style.borderTopWidth) || 0;
        const borderRight = parseFloat(style.borderRightWidth) || 0;
        const borderBottom = parseFloat(style.borderBottomWidth) || 0;

        // Only the axis that is actually clipped gets intersected, so an
        // ancestor clipping vertically cannot also crop a run horizontally
        // just because it is somewhere in the chain.
        if (clipsX || hasClipPath || hasLegacyClip) {
          left = Math.max(left, box.left + borderLeft);
          right = Math.min(right, box.right - borderRight);
        }
        if (clipsY || hasClipPath || hasLegacyClip) {
          top = Math.max(top, box.top + borderTop);
          bottom = Math.min(bottom, box.bottom - borderBottom);
        }
        if (right - left < 1 || bottom - top < 1) return null;
      }
      return new DOMRect(left, top, right - left, bottom - top);
    };

    const occludedByAd: string[] = [];
    const occludedByOwnContent: string[] = [];
    const tinyTargets: string[] = [];

    for (const el of Array.from(document.querySelectorAll(INTERACTIVE))) {
      const rect = el.getBoundingClientRect();
      if (!onScreen(rect)) continue;

      if (rect.width < 8 || rect.height < 8) {
        tinyTargets.push(\`\${describe(el)} (\${Math.round(rect.width)}x\${Math.round(rect.height)}px)\`);
      }

      const { x, y } = centreOf(rect);
      const top = document.elementFromPoint(x, y);
      if (top === null || related(top, el)) continue;
      // A <label> sitting over its own field is intentional, not occlusion.
      if (top.tagName === 'LABEL' && el.id !== '' && top.getAttribute('for') === el.id) continue;

      const line = \`\${describe(el)} is covered by \${describe(top)}\`;
      (isForeign(top) ? occludedByAd : occludedByOwnContent).push(line);
    }
    /* ------------------------------------------------------------------ *
     * Text on top of text
     *
     * Measured by comparing the *glyph* rectangles of two text runs, obtained
     * from a Range rather than from the elements containing them. Two reasons,
     * both learned the hard way:
     *
     * An element's box is usually far larger than its letters, so comparing
     * element boxes reports collisions between things that visibly do not
     * touch. A Range's client rects are the line boxes — where the letters
     * actually are.
     *
     * And \`elementFromPoint\` cannot see this case at all. It hit-tests boxes,
     * and text that has overflowed its container is by definition outside the
     * box it belongs to — which is precisely the defect being looked for. A
     * fixed-height menu header whose label wraps to a second line renders that
     * line *below its own box*, on top of whatever follows; asking what is on
     * top at those coordinates returns the wrong answer, or none.
     * ------------------------------------------------------------------ */
    const textBehindText: string[] = [];
    const textBehindFixedOverlay: string[] = [];
    // Walks up from an element to see whether a \`position: fixed\` or
    // \`position: sticky\` ancestor pins it to the viewport — a consent
    // banner, a sticky header. Those are dismissible in one click and the
    // covered text underneath is not misrendered, only temporarily hidden, so
    // a collision involving one is reported rather than asserted.
    const isFixedOrSticky = (el: Element): boolean => {
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const position = getComputedStyle(node).position;
        if (position === 'fixed' || position === 'sticky') return true;
      }
      return false;
    };
    const runs: Array<{ text: string; parent: Element; rect: DOMRect }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);

    for (let node = walker.nextNode(); node !== null && runs.length < 400; node = walker.nextNode()) {
      const text = (node.textContent ?? '').replace(/\\s+/g, ' ').trim();
      if (text.length < 2) continue;
      const parent = node.parentElement;
      if (parent === null) continue;
      // Script and style contents are text nodes too, and are never rendered.
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(parent.tagName)) continue;
      if (invisible(parent)) continue;

      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects());
      range.detach();
      for (const rect of rects) {
        // Compare what the browser paints, not what layout proposed.
        const painted = paintedRect(rect, parent);
        if (painted !== null && onScreen(painted)) runs.push({ text, parent, rect: painted });
      }
    }

    const overlapArea = (a: DOMRect, b: DOMRect): number => {
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return width > 0 && height > 0 ? width * height : 0;
    };

    for (let i = 0; i < runs.length && textBehindText.length + textBehindFixedOverlay.length < 12; i += 1) {
      for (let j = i + 1; j < runs.length && textBehindText.length + textBehindFixedOverlay.length < 12; j += 1) {
        const a = runs[i];
        const b = runs[j];
        if (a === undefined || b === undefined) continue;
        // Nested or inline-sibling text within one block shares a line by
        // design — \`<p>text <b>bold</b></p>\` is not a collision.
        if (related(a.parent, b.parent)) continue;
        // An advertisement on top is already reported as occlusion; saying it
        // twice under two headings helps nobody.
        if (isForeign(a.parent) || isForeign(b.parent)) continue;

        const area = overlapArea(a.rect, b.rect);
        if (area === 0) continue;
        const smaller = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
        // A grazing touch at a shared edge is rounding, not a defect. Requiring
        // a third of the smaller run to be buried keeps this to real collisions.
        if (smaller <= 0 || area / smaller < 0.3) continue;

        const line = \`"\${a.text.slice(0, 36)}" (\${describe(a.parent)}) collides with "\${b.text.slice(0, 36)}" (\${describe(
          b.parent,
        )})\`;
        // The threshold and the pair loop are untouched — this only decides
        // which bucket a genuine collision lands in, not whether it counts as
        // one.
        if (isFixedOrSticky(a.parent) || isFixedOrSticky(b.parent)) {
          textBehindFixedOverlay.push(line);
        } else {
          textBehindText.push(line);
        }
      }
    }


    // Content wider than the window it was rendered into. The viewport is
    // configured by this project, so it is a declared fact rather than a guess.
    const overflowing: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.right > window.innerWidth + 1 && rect.left < window.innerWidth) {
          overflowing.push(\`\${describe(el)} extends \${Math.round(rect.right - window.innerWidth)}px past the viewport\`);
          if (overflowing.length >= 8) break;
        }
      }
    }

    // Text cut off by a container that hides its own overflow. The oracle is the
    // element's own measurements disagreeing, not anybody's taste.
    const clipped: string[] = [];
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      if (el.children.length > 0) continue;
      if ((el.textContent ?? '').trim() === '') continue;
      const style = getComputedStyle(el);
      if (style.overflow === 'visible' && style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
        clipped.push(\`\${describe(el)} is clipped by its container\`);
        if (clipped.length >= 8) break;
      }
    }

    return { occludedByAd, textBehindText, textBehindFixedOverlay, occludedByOwnContent, tinyTargets, overflowing, clipped };
  });
}

/** Fold one scan's results into assertions and annotations. */
function reportLayout(findings: LayoutFindings, where: string, testInfo: TestInfo): void {
  // The two hard calls. An advert on top of a link means the user cannot click
  // it; text on top of text means one of them cannot be read. Neither is ever
  // somebody's intention.
  expect.soft(findings.occludedByAd, \`content covered by a third-party frame on \${where}\`).toEqual([]);
  expect.soft(findings.textBehindText, \`text rendered behind other text on \${where}\`).toEqual([]);

  const notes: Array<[string, string[]]> = [
    ['overlap', findings.occludedByOwnContent],
    ['overlay-text', findings.textBehindFixedOverlay],
    ['viewport-overflow', findings.overflowing],
    ['clipped-text', findings.clipped],
    ['small-target', findings.tinyTargets],
  ];
  for (const [type, items] of notes) {
    if (items.length > 0) {
      testInfo.annotations.push({ type, description: \`\${where}: \${items.slice(0, 10).join(' | ')}\` });
    }
  }
}

/** Measure the page in the state it loads in. */
export async function expectReachableContent(page: Page, where: string, testInfo: TestInfo): Promise<void> {
  reportLayout(await scanLayout(page), where, testInfo);
}

/** How many disclosure controls one page is opened before we stop. */
const MAX_EXPANSIONS = 10;

/**
 * Open the page's disclosure controls and measure the layout each time.
 *
 * Collapsed markup hides layout defects. A menu label that fits comfortably
 * while its group is shut can overflow the moment the group opens and land on
 * top of the submenu underneath it — and the closed page shows no sign of it.
 * This is the same failure this project keeps meeting from a different angle:
 * a defect in a state nobody visited is a defect nobody finds.
 *
 * Controls are chosen conservatively. \`aria-expanded\` and \`<summary>\` are
 * unambiguous declarations that a thing opens something, so they are always
 * safe. \`extraControls\` lets the generator add locators the crawl observed
 * revealing content without navigating — the strongest evidence available,
 * since it was watched rather than guessed at.
 *
 * The page is reloaded between controls. Opening five menus at once measures a
 * state a user would rarely reach, and worse, makes it impossible to say which
 * of the five caused a collision.
 */
export async function expectReachableAfterExpanding(
  page: Page,
  url: string,
  where: string,
  testInfo: TestInfo,
  controlNames: readonly string[] = [],
): Promise<void> {
  const declared = page.locator('[aria-expanded="false"], summary, details:not([open]) > summary');
  const declaredCount = Math.min(await declared.count(), MAX_EXPANSIONS);

  const targets: Array<{ label: string; open: () => Promise<void> }> = [];
  for (let index = 0; index < declaredCount; index += 1) {
    targets.push({
      label: \`disclosure #\${index + 1}\`,
      open: async () => {
        await declared.nth(index).click({ timeout: 5_000 });
      },
    });
  }
  for (const name of controlNames.slice(0, MAX_EXPANSIONS)) {
    targets.push({
      label: name,
      open: async () => {
        await page.getByText(name, { exact: true }).first().click({ timeout: 5_000 });
      },
    });
  }

  if (targets.length === 0) {
    testInfo.annotations.push({
      type: 'expanded-layout',
      description: \`\${where}: no disclosure controls found — only the initial state was measured\`,
    });
    return;
  }
  if (targets.length >= MAX_EXPANSIONS) {
    // Never let a cap read as full coverage.
    testInfo.annotations.push({
      type: 'expanded-layout',
      description: \`\${where}: measuring the first \${MAX_EXPANSIONS} disclosure control(s); any beyond that are NOT covered\`,
    });
  }

  const combined: LayoutFindings = { ...EMPTY_LAYOUT };
  for (const target of targets) {
    try {
      await page.goto(url);
      await settle(page);
      await target.open();
      // A disclosure usually animates. Waiting for the box to stop moving is
      // the difference between measuring the final layout and measuring a
      // frame somewhere in the middle of a transition.
      await page.waitForFunction(
        () => {
          const key = '__stsLayoutSettle';
          const store = window as unknown as Record<string, unknown>;
          const now = document.body.scrollHeight + document.body.scrollWidth;
          const previous = store[key];
          store[key] = now;
          return previous === now;
        },
        undefined,
        { timeout: 5_000, polling: 120 },
      ).catch(() => {});

      const findings = await scanLayout(page);
      for (const key of Object.keys(combined) as Array<keyof LayoutFindings>) {
        for (const item of findings[key]) {
          const line = \`after opening \${target.label}: \${item}\`;
          if (!combined[key].includes(line)) combined[key].push(line);
        }
      }
    } catch (error) {
      // A control that will not open is not a layout finding. Note it and move
      // on rather than failing a layout test for an unrelated reason.
      testInfo.annotations.push({
        type: 'expanded-layout',
        description: \`\${where}: could not open \${target.label} — \${(error as Error).message.split('\\n')[0]}\`,
      });
    }
  }

  reportLayout(combined, \`\${where} (expanded)\`, testInfo);
}

/** Markup hygiene: is what rendered actually well-formed output? */
export async function expectCleanMarkup(page: Page, origin: string, where: string): Promise<void> {
  // An image the browser finished loading with no intrinsic width did not load.
  // Same-origin only: broken ad creatives are not this site's defect.
  const brokenImages = await page.evaluate((o) => {
    return Array.from(document.querySelectorAll('img'))
      .filter((img) => img.complete && img.naturalWidth === 0 && img.currentSrc.startsWith(o))
      .map((img) => img.currentSrc);
  }, origin);
  expect.soft(brokenImages, \`broken images on \${where}\`).toEqual([]);

  // Output that leaked its own plumbing. Nobody needs a specification to know
  // "[object Object]" is not a product name. The pattern set is kept tight on
  // purpose: bare "undefined" and "null" occur in legitimate prose often enough
  // to cost more in false alarms than they are worth.
  const leaked = await page.evaluate(() => {
    const text = document.body?.innerText ?? '';
    const patterns = [/\\[object [A-Z]\\w+\\]/g, /\\{\\{[^}]{1,60}\\}\\}/g, /\\$\\{[^}]{1,60}\\}/g, /\\bNaN\\b/g];
    return patterns.flatMap((p) => Array.from(text.match(p) ?? []));
  });
  expect.soft(leaked, \`leaked template placeholders on \${where}\`).toEqual([]);

  // The HTML spec requires document-unique ids, so this is a specified oracle
  // that ships with the platform and needs no application spec. Duplicates make
  // label association and every getElementById lookup pick the wrong node.
  const duplicateIds = await page.evaluate(() => {
    const counts = new Map<string, number>();
    for (const element of Array.from(document.querySelectorAll('[id]'))) {
      if (element.id !== '') counts.set(element.id, (counts.get(element.id) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .filter(([, n]) => n > 1)
      .map(([id, n]) => \`\${id} x\${n}\`);
  });
  expect.soft(duplicateIds, \`duplicate DOM ids on \${where}\`).toEqual([]);

  // Anything but UTF-8 turns accented and non-Latin input into mojibake on the
  // round trip, surfacing as a data bug long after its cause.
  const charset = await page.evaluate(() => document.characterSet);
  expect.soft(charset, \`document encoding on \${where}\`).toBe('UTF-8');
}
`;
}

/**
 * A note listing what the crawl already saw here.
 *
 * Without it, a battery that fails on its very first run looks like a broken
 * generator. With it, a reader can see the tool is reporting a defect it already
 * has evidence for, rather than one it predicted.
 */
function evidenceComment(page: PageNode): string[] {
  if (page.consoleErrors.length === 0 && page.failedRequests.length === 0) return [];
  const lines = [
    '//',
    '// The crawl already observed the following here. If this fails on its first',
    '// run that is the correct result — these were seen, not predicted:',
  ];
  for (const error of page.consoleErrors.slice(0, 8)) lines.push(`//   console: ${comment(error)}`);
  for (const request of page.failedRequests.slice(0, 8)) {
    lines.push(`//   request: ${request.status} ${comment(request.url, 120)}`);
  }
  lines.push('//');
  return lines;
}

/**
 * Controls worth opening on this page, by accessible name.
 *
 * Two sources, in order of how much they can be trusted.
 *
 * The crawl's own interaction sweep is the strong one: a control it operated
 * that revealed something and did *not* navigate is, by observation, a
 * disclosure. That is a fact rather than an inference, and this project's whole
 * design rests on preferring the former.
 *
 * When the sweep has not run — it is off by default — fall back to the
 * accessible names of non-link controls. A link is excluded because clicking it
 * navigates, and the point here is to change the current page's layout rather
 * than leave it. `aria-expanded` and `<summary>` need no list at all: the
 * support module finds those itself, since the attribute *is* the declaration.
 */
export function disclosureControls(page: PageNode, limit = 8): string[] {
  const observed = page.interactions
    .filter((outcome) => outcome.skippedReason === null && !outcome.urlChanged && outcome.appeared.length > 0)
    .map((outcome) => outcome.control);
  if (observed.length > 0) return [...new Set(observed)].slice(0, limit);

  const names: string[] = [];
  for (const candidate of page.interactive) {
    // The sweep's safety rules, minus its role policy. Without the safety half
    // this would happily click "Submit" on a live site, in a test that is
    // nominally about layout and sits outside the allowWrites gate — a
    // read-only check quietly performing writes, which does not stop being a
    // mistake because the caller is measuring pixels.
    //
    // The role half is deliberately not applied. The sweep only operates
    // things carrying a button or menuitem role, which is right for it and
    // wrong here: the accordions this probe exists to open are plain divs with
    // click handlers on most of the web, demoqa's included.
    if (dangerousByName(candidate.expression) !== null) continue;
    // Links navigate; buttons and headings toggle. Only the latter can reveal
    // a layout defect on the page we are standing on.
    if (/getByRole\('link'/.test(candidate.expression)) continue;
    if (candidate.matchCount !== 1) continue;
    const name =
      /name:\s*'((?:[^'\\]|\\.)*)'/.exec(candidate.expression)?.[1] ??
      /getBy(?:Text|Label|Placeholder)\('((?:[^'\\]|\\.)*)'/.exec(candidate.expression)?.[1];
    if (name === undefined || name.trim() === '') continue;
    const unescaped = name.replace(/\\'/g, "'");
    if (!names.includes(unescaped)) names.push(unescaped);
    if (names.length >= limit) break;
  }
  return names;
}

/**
 * Render the health block for one page: two tests inside one marker block.
 *
 * Split into two tests deliberately. Runtime failures and markup failures get
 * fixed by different people, and merging them means a noisy duplicate `id`
 * masks a real uncaught exception on the same page.
 */
export function renderHealthBlock(testCase: TestCase, page: PageNode): string {
  const path = pathOf(page);
  const origin = originOf(page);
  const lines: string[] = [];

  lines.push(`// @generated-start ${testCase.id}`);
  lines.push('//');
  lines.push('// Implicit oracles — wrong without a specification. No domain knowledge, no');
  lines.push('// requirements document and no human declaration is needed to know the expected');
  lines.push('// answer is "none". Rendered deterministically; no model wrote this.');
  lines.push(...evidenceComment(page));
  lines.push(`test(${literal(testCase.title)}, async ({ page }, testInfo) => {`);
  lines.push(`  const health = watchHealth(page, ${literal(origin)});`);
  lines.push(`  const response = await page.goto(${literal(path)});`);
  lines.push('  await settle(page);');
  lines.push(`  expectHealthy(health, response, ${literal(path)}, testInfo);`);
  lines.push('});');
  lines.push('');
  lines.push(`test(${literal(`${testCase.title} — markup and layout`)}, async ({ page }, testInfo) => {`);
  lines.push(`  await page.goto(${literal(path)});`);
  lines.push('  await settle(page);');
  lines.push(`  await expectCleanMarkup(page, ${literal(origin)}, ${literal(path)});`);
  lines.push('  // Is the content actually reachable, or is something sitting on top of it?');
  lines.push(`  await expectReachableContent(page, ${literal(path)}, testInfo);`);
  lines.push('});');
  lines.push('');
  lines.push('// Collapsed markup hides layout defects: a menu label that fits while its');
  lines.push('// group is shut can overflow onto the submenu the moment it opens. The');
  lines.push('// closed page shows no sign of it, so the page is measured again in each');
  lines.push('// opened state.');
  lines.push(`test(${literal(`${testCase.title} — layout when menus are open`)}, async ({ page }, testInfo) => {`);
  lines.push(`  await page.goto(${literal(path)});`);
  lines.push('  await settle(page);');
  lines.push(
    `  await expectReachableAfterExpanding(page, ${literal(path)}, ${literal(path)}, testInfo, ${JSON.stringify(
      disclosureControls(page),
    )});`,
  );
  lines.push('});');
  lines.push(`// @generated-end ${testCase.id}`);

  return lines.join('\n');
}

/** The import line every health spec file needs. */
export const HEALTH_IMPORT =
  'import {\n' +
  '  expectCleanMarkup,\n' +
  '  expectHealthy,\n' +
  '  expectReachableAfterExpanding,\n' +
  '  expectReachableContent,\n' +
  '  settle,\n' +
  '  watchHealth,\n' +
  "} from './support/health.js';";

/** @deprecated Kept so existing imports keep working; use {@link renderHealthBlock}. */
export const renderConsoleBlock = renderHealthBlock;
