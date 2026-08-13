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
 * worse than no alarm. So third-party noise is *collected and printed* — visible
 * to anyone who looks — but only same-origin failures are asserted on.
 *
 * ## What is deliberately not asserted
 *
 * Native dialogs are dismissed and reported, never asserted on. A dialog is only
 * a defect if it fired somewhere it was not meant to, and a plain navigation test
 * has no way to know where that is. Asserting on it would be a Tier-C guess
 * wearing Tier-A clothes, which is the single most expensive thing this tool can
 * emit.
 */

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
 * A note in the generated file listing what the crawl already saw here.
 *
 * Without it, a battery that fails on its very first run looks like a broken
 * generator. With it, the reader can see the tool is reporting a defect it
 * already has evidence for.
 */
function evidenceComment(page: PageNode): string[] {
  if (page.consoleErrors.length === 0 && page.failedRequests.length === 0) return [];
  const lines = [
    '//',
    '// The crawl already observed the following here. If this fails on its first',
    '// run that is the correct result — these are real, and were seen, not predicted:',
  ];
  for (const error of page.consoleErrors.slice(0, 8)) lines.push(`//   console: ${comment(error)}`);
  for (const request of page.failedRequests.slice(0, 8)) {
    lines.push(`//   request: ${request.status} ${comment(request.url, 120)}`);
  }
  lines.push('//');
  return lines;
}

/**
 * Listener block shared by both tests.
 *
 * Registered before `goto`, because an error thrown during load is missed by a
 * listener attached after it — the commonest way a health check quietly passes.
 */
function listeners(): string[] {
  return [
    '  const pageErrors: string[] = [];',
    '  const consoleErrors: string[] = [];',
    '  const failedRequests: string[] = [];',
    '  const serverErrors: string[] = [];',
    '  const mixedContent: string[] = [];',
    '  const dialogs: string[] = [];',
    '  // Collected and printed, never asserted on: third parties break constantly',
    '  // and their breakage is not this site\'s defect.',
    '  const thirdParty: string[] = [];',
    '',
    "  page.on('pageerror', (error) => {",
    '    pageErrors.push(`${error.name}: ${error.message}`);',
    '  });',
    '',
    "  page.on('console', (message) => {",
    "    if (message.type() !== 'error') return;   // warnings are routine, not defects",
    '    const from = message.location().url;',
    '    // A console error with no source URL came from the document itself.',
    '    const mine = from === undefined || from === \'\' || sameOrigin(from);',
    '    (mine ? consoleErrors : thirdParty).push(`${message.text()} (${from})`);',
    '  });',
    '',
    "  page.on('requestfailed', (request) => {",
    "    const reason = request.failure()?.errorText ?? 'unknown';",
    '    // An aborted request is usually navigation cancelling in-flight work,',
    '    // not a failure.',
    "    if (reason.includes('ERR_ABORTED')) return;",
    '    const line = `${request.url()} — ${reason}`;',
    '    (sameOrigin(request.url()) ? failedRequests : thirdParty).push(line);',
    '  });',
    '',
    "  page.on('response', (response) => {",
    '    if (response.status() < 400) return;',
    '    const line = `${response.status()} ${response.url()}`;',
    '    (sameOrigin(response.url()) ? serverErrors : thirdParty).push(line);',
    '  });',
    '',
    "  page.on('request', (request) => {",
    "    if (secureDocument && request.url().startsWith('http://')) {",
    '      mixedContent.push(request.url());',
    '    }',
    '  });',
    '',
    '  // Dismissed so an unexpected dialog cannot deadlock the run — a hazard that',
    '  // previously hung a whole suite for thirty seconds. Reported, not asserted:',
    '  // whether a dialog belongs here is a judgement this test cannot make.',
    "  page.on('dialog', (dialog) => {",
    '    dialogs.push(`${dialog.type()}: ${dialog.message()}`);',
    '    void dialog.dismiss();',
    '  });',
  ];
}

/** `sameOrigin` / `secureDocument` helpers, emitted once per test. */
function preamble(origin: string): string[] {
  return [
    `  const ORIGIN = ${literal(origin)};`,
    "  const secureDocument = ORIGIN.startsWith('https://');",
    '  const sameOrigin = (url: string): boolean => url.startsWith(ORIGIN);',
  ];
}

/** Print third-party findings so they are visible without failing the run. */
function reportNoise(): string[] {
  return [
    '',
    '  if (thirdParty.length > 0) {',
    '    testInfo.annotations.push({',
    "      type: 'third-party',",
    '      description: `not asserted on: ${thirdParty.slice(0, 20).join(\' | \')}`,',
    '    });',
    '  }',
    '  if (dialogs.length > 0) {',
    "    testInfo.annotations.push({ type: 'dialog', description: dialogs.join(' | ') });",
    '  }',
  ];
}

/**
 * Test 1 — runtime health. Did anything actually break while the page ran?
 *
 * Every assertion here has an implicit oracle: no spec, no reference, no human
 * input is needed to know the answer should be "no".
 */
function runtimeTest(testCase: TestCase, page: PageNode): string[] {
  const path = pathOf(page);
  const lines: string[] = [];

  lines.push(`test(${literal(testCase.title)}, async ({ page }, testInfo) => {`);
  lines.push(...preamble(originOf(page)));
  lines.push('');
  lines.push(...listeners());
  lines.push('');
  lines.push(`  const response = await page.goto(${literal(path)});`);
  lines.push('  // Best-effort settle. Ad and analytics iframes on real sites poll forever,');
  lines.push('  // so a hard networkidle wait would time out on pages that are perfectly fine.');
  lines.push("  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});");
  lines.push('');
  lines.push('  // A7 — the document itself must not be a server error.');
  lines.push(`  expect(response?.status() ?? 0, ${literal(`navigation status for ${path}`)}).toBeLessThan(400);`);
  lines.push('');
  lines.push('  // A1/A2 — an uncaught exception is a defect on any site, in any domain.');
  lines.push(`  expect.soft(pageErrors, ${literal(`uncaught JavaScript errors on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A3 — console errors from this origin. Warnings excluded on purpose.');
  lines.push(`  expect.soft(consoleErrors, ${literal(`console errors on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A5 — requests that never completed.');
  lines.push(`  expect.soft(failedRequests, ${literal(`failed requests on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A6 — 4xx/5xx on resources this site asked for.');
  lines.push(`  expect.soft(serverErrors, ${literal(`error responses on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A9 — an https document pulling http subresources. The browser blocks');
  lines.push('  // scripts and stylesheets outright, so this breaks features silently.');
  lines.push(`  expect.soft(mixedContent, ${literal(`mixed content on ${path}`)}).toEqual([]);`);
  lines.push(...reportNoise());
  lines.push('});');

  return lines;
}

/**
 * Test 2 — markup hygiene. Is what rendered actually well-formed output?
 *
 * Split from runtime health deliberately. These fail for different reasons and
 * get fixed by different people; merging them means one noisy duplicate `id`
 * masks a real uncaught exception on the same page.
 */
function hygieneTest(testCase: TestCase, page: PageNode): string[] {
  const path = pathOf(page);
  const lines: string[] = [];

  lines.push(`test(${literal(`${testCase.title} — markup hygiene`)}, async ({ page }) => {`);
  lines.push(`  const ORIGIN = ${literal(originOf(page))};`);
  lines.push(`  await page.goto(${literal(path)});`);
  lines.push("  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});");
  lines.push('');
  lines.push('  // A10 — an image the browser finished loading with no intrinsic width');
  lines.push('  // did not load. Restricted to this origin: broken ad creatives are noise.');
  lines.push('  const brokenImages = await page.evaluate((origin) => {');
  lines.push("    return Array.from(document.querySelectorAll('img'))");
  lines.push('      .filter((img) => img.complete && img.naturalWidth === 0 && img.currentSrc.startsWith(origin))');
  lines.push('      .map((img) => img.currentSrc);');
  lines.push('  }, ORIGIN);');
  lines.push(`  expect.soft(brokenImages, ${literal(`broken images on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A11 — output that leaked its own plumbing. Nobody needs a specification');
  lines.push('  // to know "[object Object]" is not a product name. The pattern set is kept');
  lines.push('  // deliberately tight: bare "undefined" and "null" appear in legitimate');
  lines.push('  // prose often enough to cost more in false alarms than they are worth.');
  lines.push('  const leaked = await page.evaluate(() => {');
  lines.push('    const text = document.body?.innerText ?? \'\';');
  lines.push('    const patterns = [/\\[object [A-Z]\\w+\\]/g, /\\{\\{[^}]{1,60}\\}\\}/g, /\\$\\{[^}]{1,60}\\}/g, /\\bNaN\\b/g];');
  lines.push('    return patterns.flatMap((p) => Array.from(text.match(p) ?? []));');
  lines.push('  });');
  lines.push(`  expect.soft(leaked, ${literal(`leaked template placeholders on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A12 — the HTML spec requires document-unique ids. This is a specified');
  lines.push('  // oracle that ships with the platform, so it needs no app spec. Duplicates');
  lines.push('  // make label association and any getElementById lookup pick the wrong node.');
  lines.push('  const duplicateIds = await page.evaluate(() => {');
  lines.push('    const counts = new Map<string, number>();');
  lines.push("    for (const element of Array.from(document.querySelectorAll('[id]'))) {");
  lines.push('      const id = element.id;');
  lines.push("      if (id !== '') counts.set(id, (counts.get(id) ?? 0) + 1);");
  lines.push('    }');
  lines.push('    return Array.from(counts.entries()).filter(([, n]) => n > 1).map(([id, n]) => `${id} ×${n}`);');
  lines.push('  });');
  lines.push(`  expect.soft(duplicateIds, ${literal(`duplicate DOM ids on ${path}`)}).toEqual([]);`);
  lines.push('');
  lines.push('  // A14 — anything but UTF-8 turns accented and non-Latin input into mojibake');
  lines.push('  // on the round trip, which shows up as a data bug long after the cause.');
  lines.push('  const charset = await page.evaluate(() => document.characterSet);');
  lines.push(`  expect.soft(charset, ${literal(`document encoding on ${path}`)}).toBe('UTF-8');`);
  lines.push('});');

  return lines;
}

/**
 * Render the generated block for one `console`-category case.
 *
 * Emits two tests, not one, inside a single marker block — the block is the unit
 * of regeneration, and these two are always regenerated together.
 */
export function renderHealthBlock(testCase: TestCase, page: PageNode): string {
  const lines: string[] = [];
  lines.push(`// @generated-start ${testCase.id}`);
  lines.push('//');
  lines.push('// Tier A — implicit oracles. Every assertion below is wrong-without-a-spec:');
  lines.push('// no domain knowledge, no requirements document and no human declaration is');
  lines.push('// needed to know the expected answer is "none". Rendered deterministically,');
  lines.push('// never written by a model.');
  lines.push(...evidenceComment(page));
  lines.push(...runtimeTest(testCase, page));
  lines.push('');
  lines.push(...hygieneTest(testCase, page));
  lines.push(`// @generated-end ${testCase.id}`);
  return lines.join('\n');
}

/** @deprecated Kept so existing imports keep working; use {@link renderHealthBlock}. */
export const renderConsoleBlock = renderHealthBlock;
