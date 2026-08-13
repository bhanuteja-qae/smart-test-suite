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
  lines.push(`test(${literal(`${testCase.title} — markup hygiene`)}, async ({ page }) => {`);
  lines.push(`  await page.goto(${literal(path)});`);
  lines.push('  await settle(page);');
  lines.push(`  await expectCleanMarkup(page, ${literal(origin)}, ${literal(path)});`);
  lines.push('});');
  lines.push(`// @generated-end ${testCase.id}`);

  return lines.join('\n');
}

/** The import line every health spec file needs. */
export const HEALTH_IMPORT =
  "import { expectCleanMarkup, expectHealthy, settle, watchHealth } from './support/health.js';";

/** @deprecated Kept so existing imports keep working; use {@link renderHealthBlock}. */
export const renderConsoleBlock = renderHealthBlock;
