import type { Page } from 'playwright';
import type { InteractionOutcome, SelectorCandidate } from '../types/index.js';
import type { LogFn } from './crawl.js';

/**
 * Operate safe controls and record what actually happens.
 *
 * This is the structural answer to the tool's central failure. Every wrong
 * assertion it has produced concerned post-interaction behaviour that was never
 * observed — a form that navigates to a server-rendered error page rather than
 * staying put, a URL that never gained its expected query string, a dialog that
 * blocked a run for thirty seconds. The planner was asked to predict those from
 * static markup and guessed plausibly, which is the worst kind of wrong.
 *
 * It is also the first thing the crawler does that *acts* on a site rather than
 * reading it, so the safety rules below are deliberately conservative and the
 * whole sweep is off by default.
 */

/** Accessible names that must never be clicked, however the page describes them. */
const DESTRUCTIVE =
  /\b(delete|remove|destroy|drop|erase|clear all|log ?out|sign ?out|unsubscribe|cancel account|close account|deactivate|pay|buy|purchase|checkout|place order|confirm order|submit order)\b/i;

/** How long to let the page settle after an interaction before diffing. */
const SETTLE_TIMEOUT_MS = 2_000;
/** Cap on a single click; a control that hangs longer is not worth the wall clock. */
const CLICK_TIMEOUT_MS = 3_000;

export interface SweepOptions {
  page: Page;
  candidates: readonly SelectorCandidate[];
  /** Same list the crawler uses to decide which URLs to avoid. */
  isExcluded: (value: string) => boolean;
  max: number;
  onLog: LogFn;
}

/**
 * Reason this control is dangerous *by name*, or null.
 *
 * Split out from {@link unsafeReason} because it is the half that generalises.
 * "Never click Delete" holds wherever a control is clicked and whatever the
 * caller wants from it; "only click things with a button role" is a policy the
 * sweep chose, and a stricter one than a layout probe needs — most accordions
 * on the web are plain divs with click handlers and no role at all.
 *
 * Keeping the two apart lets a caller take the safety without the policy,
 * rather than copying the dangerous-words list and letting it drift.
 */
export function dangerousByName(expression: string): string | null {
  // Submitting is the business of the allowWrites gate, not of a passive probe.
  if (/submit/i.test(expression)) return 'looks like a submit control';
  if (DESTRUCTIVE.test(expression)) return 'destructive-sounding control';
  return null;
}

/** Reason this control must not be operated, or null if it is safe. */
export function unsafeReason(
  candidate: SelectorCandidate,
  isExcluded: (value: string) => boolean,
): string | null {
  const expression = candidate.expression;

  const dangerous = dangerousByName(expression);
  if (dangerous !== null) return dangerous;
  if (isExcluded(expression)) return 'matches an exclude pattern';
  // A frame-scoped control needs its own page context to diff against; the sweep
  // works on the main document only.
  if (candidate.frame !== null) return 'inside an iframe';
  // Only operate things that are meant to be operated.
  if (!/getByRole\('(button|link|tab|checkbox|switch|menuitem)'/.test(expression)) {
    return 'not an operable control';
  }
  return null;
}

/**
 * Accessible-name lines from an ARIA snapshot, as a comparable set.
 *
 * State markers are part of the key on purpose: a toggle that flips
 * `aria-pressed` changes nothing about which elements exist, so comparing names
 * alone reported "no observable change" for exactly the controls whose state
 * change is the only thing worth asserting.
 */
function nameSet(snapshot: string): Set<string> {
  const out = new Set<string>();
  for (const line of snapshot.split('\n')) {
    // `- button "Save" [disabled]` — a named element.
    const named = /^\s*-\s*([a-z]+)\s+"([^"]+)"(.*)$/.exec(line);
    if (named !== null) {
      const state = (named[3] ?? '').match(/\[[a-z]+(?:=[^\]]*)?\]/g) ?? [];
      out.add(`${named[1]} "${named[2]}"${state.join('')}`);
      continue;
    }
    // `- status: Loaded at last` — an element carrying text but no accessible
    // name. Missing this form meant lazily-rendered content registered as "no
    // observable change", which is the single behaviour the sweep exists to see.
    const texted = /^\s*-\s*([a-z]+):\s*(.+?)\s*$/.exec(line);
    if (texted !== null && (texted[2] ?? '').length > 0) {
      out.add(`${texted[1]}: ${(texted[2] ?? '').slice(0, 80)}`);
    }
  }
  return out;
}

export async function sweepInteractions(opts: SweepOptions): Promise<InteractionOutcome[]> {
  const { page, candidates, isExcluded, max, onLog } = opts;
  const outcomes: InteractionOutcome[] = [];
  if (max <= 0) return outcomes;

  const startUrl = page.url();
  let operated = 0;

  for (const candidate of candidates) {
    if (operated >= max) break;

    const reason = unsafeReason(candidate, isExcluded);
    if (reason !== null) {
      outcomes.push(blank(candidate.expression, reason));
      continue;
    }

    // A dialog blocks the click that opened it until it is handled, so the
    // handler must be registered before the click and must always answer.
    let dialog: InteractionOutcome['dialog'] = null;
    const onDialog = (d: import('playwright').Dialog): void => {
      dialog = { type: d.type(), message: d.message().slice(0, 300) };
      void d.dismiss().catch(() => undefined);
    };
    const requests: string[] = [];
    const onRequest = (request: import('playwright').Request): void => {
      const type = request.resourceType();
      if (type === 'xhr' || type === 'fetch') {
        requests.push(`${request.method()} ${request.url().slice(0, 200)}`);
      }
    };
    const consoleErrors: string[] = [];
    const onConsole = (message: import('playwright').ConsoleMessage): void => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200));
    };

    page.on('dialog', onDialog);
    page.on('request', onRequest);
    page.on('console', onConsole);

    const startedAt = Date.now();
    let before = '';
    try {
      before = await page.locator('body').ariaSnapshot();
      await evaluateClick(page, candidate.expression);

      // Waiting on networkidle alone is wrong: a control that renders from a
      // timer triggers no request, so networkidle resolves instantly and the
      // snapshot is taken before anything changed — reporting "no observable
      // change" for precisely the delayed-render behaviour worth recording.
      // Poll the tree until it stops moving, which also makes settleMs the real
      // answer to "how long must a test wait for this".
      const after = await settleAndSnapshot(page, before);
      const settleMs = Date.now() - startedAt;

      const beforeNames = nameSet(before);
      const afterNames = nameSet(after);
      const appeared = [...afterNames].filter((n) => !beforeNames.has(n)).slice(0, 12);
      const disappeared = [...beforeNames].filter((n) => !afterNames.has(n)).slice(0, 12);

      const urlAfter = page.url();
      const urlChanged = urlAfter !== startUrl;

      outcomes.push({
        control: candidate.expression,
        trigger: 'click',
        urlAfter,
        urlChanged,
        appeared,
        disappeared,
        dialog,
        requests: requests.slice(0, 10),
        consoleErrors: consoleErrors.slice(0, 5),
        settleMs,
        skippedReason: null,
      });
      operated += 1;

      const summary = [
        urlChanged ? `navigated to ${urlAfter}` : null,
        dialog !== null ? `dialog(${(dialog as { type: string }).type})` : null,
        appeared.length > 0 ? `+${appeared.length} element(s)` : null,
        requests.length > 0 ? `${requests.length} request(s)` : null,
      ]
        .filter((part) => part !== null)
        .join(', ');
      onLog('debug', `sweep: ${candidate.expression} — ${summary === '' ? 'no observable change' : summary}`);

      if (urlChanged) {
        await page.goBack({ timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);
        await page.waitForLoadState('domcontentloaded', { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);
        if (page.url() !== startUrl) {
          await page.goto(startUrl, { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);
        }
      }
    } catch (error) {
      outcomes.push(blank(candidate.expression, `interaction failed: ${describe(error)}`));
    } finally {
      page.off('dialog', onDialog);
      page.off('request', onRequest);
      page.off('console', onConsole);
    }
  }

  return outcomes;
}

/**
 * Click via the same expression codegen will use.
 *
 * The candidate is a Playwright expression string, not a selector, so it is
 * applied by dispatching on the leading `getByX` call rather than by eval.
 */
async function evaluateClick(page: Page, expression: string): Promise<void> {
  const role = /^getByRole\('([^']+)'(?:,\s*\{\s*name:\s*'((?:[^'\\]|\\.)*)'\s*\})?\)$/.exec(expression);
  if (role !== null) {
    const name = role[2]?.replace(/\\'/g, "'");
    const locator =
      name === undefined
        ? page.getByRole(role[1] as Parameters<Page['getByRole']>[0])
        : page.getByRole(role[1] as Parameters<Page['getByRole']>[0], { name });
    await locator.first().click({ timeout: CLICK_TIMEOUT_MS });
    return;
  }
  throw new Error(`unsupported candidate form: ${expression}`);
}

/**
 * Poll the accessibility tree until it stops changing, or the budget runs out.
 *
 * Stops early once the tree has both moved away from `before` and held still for
 * one interval — the earliest moment a test could reliably assert on the result.
 */
async function settleAndSnapshot(page: Page, before: string): Promise<string> {
  const INTERVAL_MS = 150;
  let previous = before;
  let changed = false;

  for (let waited = 0; waited < SETTLE_TIMEOUT_MS; waited += INTERVAL_MS) {
    await page.waitForTimeout(INTERVAL_MS);
    const current = await page.locator('body').ariaSnapshot().catch(() => previous);
    if (current !== before) changed = true;
    if (changed && current === previous) return current;
    previous = current;
  }
  return previous;
}

function blank(control: string, skippedReason: string): InteractionOutcome {
  return {
    control,
    trigger: 'click',
    urlAfter: null,
    urlChanged: false,
    appeared: [],
    disappeared: [],
    dialog: null,
    requests: [],
    consoleErrors: [],
    settleMs: null,
    skippedReason,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.split('\n')[0] ?? 'unknown' : String(error);
}
