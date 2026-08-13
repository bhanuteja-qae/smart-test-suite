import type { LogFn } from '../crawler/crawl.js';
import type { LlmClient, LlmMessage } from '../llm/client.js';
import { selectorCatalogue, summarisePageDetail } from '../llm/chunk.js';
import { render } from '../llm/prompts.js';
import type { TestCase, TestDataSet, TestPlan } from '../types/plan.js';
import type { ApiEndpoint, PageNode, SiteInventory } from '../types/site.js';
import { HEALTH_IMPORT, HEALTH_SUPPORT_PATH, renderHealthBlock, renderHealthSupport } from './health.js';
import { splitEndpoints } from '../api/firstparty.js';
import { fixtureKeysFor, rewriteDataRef } from './fixtures.js';

/**
 * Stage 5: turn the plan into spec files (prompts `04-write-ui-specs.md` and
 * `05-write-api-specs.md`).
 *
 * One file per test category per route group, so a regenerated smoke suite never
 * touches the file holding form tests. Each case is generated independently and
 * validated before it is allowed into a file: markdown fences are stripped, and
 * any answer containing `page.locator(`, `xpath=`, `waitForTimeout` or a selector
 * expression that is not in that page's candidate list is rejected. A rejected
 * answer is retried once with the violation named; if the second answer is also
 * bad the case is dropped, logged, and recorded in a `skipped` block at the foot
 * of the file it would have joined.
 */

export interface GeneratedFile {
  /** Path relative to the project directory, always POSIX-separated. */
  relativePath: string;
  content: string;
}

export interface GenerateSpecsOptions {
  /** Mirrors the project setting; mutating specs are still emitted, but skipped. */
  allowWrites: boolean;
  /** SiteProfile risk notes, passed through to the codegen prompt. */
  riskAreas?: readonly string[];
  /** What the planner deliberately excluded, and why. */
  outOfScope?: readonly { item: string; reason: string }[];
  /**
   * Human corrections previously recorded for a route. Injected into the codegen
   * prompt so a mistake a person already fixed is not made again.
   */
  correctionsFor?: (route: string) => ReadonlyArray<{ wrong: string; right: string; reason: string }>;
}

/** A case that failed validation twice and was left out. */
export interface SkippedCase {
  id: string;
  title: string;
  reason: string;
}

/** Marker id of the block listing what codegen refused to emit. */
export const SKIPPED_BLOCK_ID = 'skipped';

/** Literal fragments that are never acceptable in generated code. */
const BANNED: readonly { needle: string; label: string }[] = [
  { needle: '.locator(', label: 'page.locator( — raw CSS/XPath locators are forbidden' },
  { needle: 'xpath=', label: 'xpath= — XPath selectors are forbidden' },
  { needle: 'waitForTimeout', label: 'waitForTimeout — arbitrary waits are forbidden' },
  { needle: 'setTimeout(', label: 'setTimeout( — arbitrary waits are forbidden' },
  { needle: 'page.$', label: 'page.$ — element handles are forbidden' },
];

/** Most endpoints a single API spec file is asked to cover. */
const MAX_ENDPOINTS_PER_FILE = 25;

export async function generateSpecs(
  plan: TestPlan,
  inv: SiteInventory,
  data: TestDataSet,
  llm: LlmClient,
  opts: GenerateSpecsOptions,
  onLog: LogFn,
): Promise<GeneratedFile[]> {
  const fixtureKeys = fixtureKeysFor(data);
  const pagesByRoute = new Map<string, PageNode>();
  for (const page of inv.pages) {
    if (!pagesByRoute.has(page.routePattern)) pagesByRoute.set(page.routePattern, page);
  }

  const uiCases = plan.cases.filter((testCase) => testCase.category !== 'api');
  const apiCases = plan.cases.filter((testCase) => testCase.category === 'api');
  onLog(
    'info',
    `generate: ${uiCases.length} UI case(s), ${apiCases.length} API case(s), ` +
      `${fixtureKeys.length} fixture key(s), allowWrites=${String(opts.allowWrites)}`,
  );

  const files: GeneratedFile[] = [];

  // ------------------------------------------------------------------ UI specs
  const groups = new Map<string, TestCase[]>();
  for (const testCase of uiCases) {
    const key = `${routeGroup(testCase.targetPage)}.${testCase.category}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [testCase]);
    else bucket.push(testCase);
  }

  for (const key of [...groups.keys()].sort()) {
    const cases = groups.get(key) ?? [];
    const relativePath = `tests/${key}.spec.ts`;
    const blocks: string[] = [];
    const skipped: SkippedCase[] = [];

    for (const testCase of cases) {
      const page = pagesByRoute.get(testCase.targetPage);
      if (page === undefined) {
        onLog('warn', `generate: skipping "${testCase.id}" — no crawled page for ${testCase.targetPage}`);
        skipped.push({ id: testCase.id, title: testCase.title, reason: 'target page missing from the inventory' });
        continue;
      }

      // Health is emitted for every page below, whether or not the planner asked
      // for it, so a planned console case here would duplicate that file.
      if (testCase.category === 'console') {
        onLog(
          'debug',
          `generate: dropping planned case "${testCase.id}" — the health battery already covers this page`,
        );
        continue;
      }

      const block = await generateUiCase(testCase, page, data, fixtureKeys, llm, onLog, opts);
      if (block === null) {
        skipped.push({
          id: testCase.id,
          title: testCase.title,
          reason: 'the model kept emitting forbidden selectors or waits',
        });
        continue;
      }
      blocks.push(block);
    }

    if (blocks.length === 0 && skipped.length === 0) continue;
    files.push({
      relativePath,
      content: assembleFile(`${key} tests for project ${plan.projectId}`, blocks, skipped),
    });
    onLog('info', `generate: ${relativePath} — ${blocks.length} test(s), ${skipped.length} skipped`);
  }

  // -------------------------------------------------------------- health specs
  //
  // Emitted for every crawled page, not for the pages the planner happened to
  // pick. These are the checks that need no specification to be right — an
  // uncaught exception is a defect on any page of any site — so the correct
  // coverage is *all of them*. Sampling implicit oracles and then spending the
  // model's attention guessing at the rest is precisely backwards.
  //
  // Costs nothing at plan time and no LLM call at generate time.
  const healthGroups = new Map<string, PageNode[]>();
  for (const page of pagesByRoute.values()) {
    const key = routeGroup(page.routePattern);
    const bucket = healthGroups.get(key);
    if (bucket === undefined) healthGroups.set(key, [page]);
    else bucket.push(page);
  }

  let healthPages = 0;
  for (const key of [...healthGroups.keys()].sort()) {
    const pages = healthGroups.get(key) ?? [];
    const blocks = pages.map((page) => renderHealthBlock(healthCaseFor(page), page));
    healthPages += pages.length;
    files.push({
      relativePath: `tests/${key}.health.spec.ts`,
      content: assembleFile(`Health battery for /${key} (project ${plan.projectId})`, blocks, [], [HEALTH_IMPORT]),
    });
  }
  if (healthPages > 0) {
    // All the plumbing lives here, so each page costs about fifteen lines
    // instead of a hundred and seventy.
    files.push({ relativePath: HEALTH_SUPPORT_PATH, content: renderHealthSupport() });
    onLog(
      'info',
      `generate: health battery covers all ${healthPages} crawled page(s) across ` +
        `${healthGroups.size} file(s) — deterministic, no model involved`,
    );
  }

  // ----------------------------------------------------------------- API specs
  //
  // First-party only. Capture records every request the browser makes; on demoqa
  // that was nineteen endpoints of which seventeen belonged to Google's ad stack
  // and reCAPTCHA. Generating tests against those spends model calls producing a
  // suite that exercises somebody else's servers.
  const { firstParty, thirdParty } = splitEndpoints(inv);
  if (thirdParty.length > 0) {
    onLog(
      'info',
      `generate: ignoring ${thirdParty.length} third-party endpoint(s) — ` +
        `${thirdParty
          .slice(0, 4)
          .map((e) => e.urlPattern)
          .join(', ')}${thirdParty.length > 4 ? ', …' : ''}`,
    );
  }
  if (apiCases.length > 0 && firstParty.length > 0) {
    for (const [group, endpoints] of groupEndpoints(selectEndpoints(firstParty, apiCases), onLog)) {
      const specId = `api-${group}`;
      const relativePath = `tests/${group}.api.spec.ts`;
      const block = await generateApiSpec(specId, endpoints, fixtureKeys, llm, onLog);
      const skipped: SkippedCase[] =
        block === null
          ? [{ id: specId, title: `API tests for /${group}`, reason: 'the model kept emitting forbidden constructs' }]
          : [];
      files.push({
        relativePath,
        content: assembleFile(`API tests for /${group} (project ${plan.projectId})`, block === null ? [] : [block], skipped),
      });
      onLog(
        'info',
        `generate: ${relativePath} — ${endpoints.length} endpoint(s)${block === null ? ' (rejected)' : ''}`,
      );
    }
  } else if (apiCases.length > 0) {
    onLog(
      'warn',
      inv.endpoints.length === 0
        ? 'generate: the plan has API cases but the crawl captured no endpoints'
        : `generate: the plan has API cases but all ${inv.endpoints.length} captured endpoint(s) are third-party`,
    );
  }

  return files;
}

/* ------------------------------------------------------------------ *
 * Per-case generation
 * ------------------------------------------------------------------ */

async function generateUiCase(
  testCase: TestCase,
  page: PageNode,
  data: TestDataSet,
  fixtureKeys: readonly string[],
  llm: LlmClient,
  onLog: LogFn,
  opts: GenerateSpecsOptions,
): Promise<string | null> {
  const candidates = selectorCatalogue(page);
  const prompt = await render('04-write-ui-specs', {
    testCase: { ...testCase, dataRefs: resolveDataRefs(testCase, data, onLog) },
    page: summarisePageDetail(page),
    selectorCandidates: candidates,
    fixtureKeys,
    // The planner's own warnings. Previously these never reached codegen, so the
    // planner could declare native dialogs dangerous and the generator would still
    // write a dialog-dependent test that deadlocked for exactly that reason.
    riskAreas: opts.riskAreas ?? [],
    outOfScope: opts.outOfScope ?? [],
    // Edits a human already made on this route. Every review used to be thrown
    // away; this is what makes the same wrong guess unrepeatable.
    corrections: opts.correctionsFor?.(testCase.targetPage) ?? [],
  });

  const source = await completeAndValidate(prompt, candidates, `case ${testCase.id}`, llm, onLog);
  if (source === null) return null;
  return extractBlock(source, testCase.id, onLog);
}

async function generateApiSpec(
  specId: string,
  endpoints: readonly ApiEndpoint[],
  fixtureKeys: readonly string[],
  llm: LlmClient,
  onLog: LogFn,
): Promise<string | null> {
  const prompt = await render('05-write-api-specs', {
    endpoints,
    fixtureKeys,
    specId,
  });

  // An API spec has no page, so its candidate list is empty: any locator at all
  // is a violation, which is exactly what prompt 05 asks for.
  const source = await completeAndValidate(prompt, [], specId, llm, onLog);
  if (source === null) return null;
  return extractBlock(source, specId, onLog);
}

/** One attempt, one retry naming the violations, then give up. */
async function completeAndValidate(
  prompt: string,
  candidates: readonly string[],
  label: string,
  llm: LlmClient,
  onLog: LogFn,
): Promise<string | null> {
  const conversation: LlmMessage[] = [{ role: 'user', content: prompt }];

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const raw = await llm.complete(conversation);
    const source = stripFences(raw);
    const violations = validateSpec(source, candidates);

    if (violations.length === 0) return source;

    onLog(
      'warn',
      `generate: ${label} rejected (attempt ${attempt}/2): ${violations.join('; ')}`,
    );
    if (attempt === 2) {
      onLog('warn', `generate: ${label} dropped after a failed retry`);
      return null;
    }

    conversation.push(
      { role: 'assistant', content: source },
      { role: 'user', content: retryMessage(violations) },
    );
  }
  return null;
}

function retryMessage(violations: readonly string[]): string {
  return [
    'Your previous output broke the hard rules:',
    ...violations.map((violation) => `- ${violation}`),
    '',
    'Rewrite the file so none of those appear. Use only selector expressions from the supplied',
    'candidate list, copied verbatim and prefixed with `page.`; never CSS, XPath or element handles;',
    'never any explicit wait — web-first assertions retry on their own. If an element has no usable',
    'candidate, leave that step out. Return only TypeScript, no markdown fences, no explanation.',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

/**
 * Every rule violation in a generated spec, as human-readable strings. An empty
 * array means the file is safe to write.
 */
/** Actions that count as the test actually exercising the page. */
const INTERACTIONS: readonly string[] = [
  '.click(',
  '.fill(',
  '.check(',
  '.uncheck(',
  '.selectOption(',
  '.press(',
  '.setInputFiles(',
  '.hover(',
  '.dragTo(',
  '.type(',
];

export function validateSpec(source: string, candidates: readonly string[]): string[] {
  const code = stripComments(source);
  const violations: string[] = [];

  for (const { needle, label } of BANNED) {
    if (code.includes(needle)) violations.push(`uses ${label}`);
  }

  // A spec that never touches the page and asserts one thing tells you nothing a
  // successful navigation had not already told you. One such spec — a console
  // check whose only assertion was that a link was visible — passed green on a
  // page with two real JavaScript errors. Vacuous tests are worse than missing
  // ones because they manufacture confidence.
  const assertions = (code.match(/\bexpect\(/g) ?? []).length;
  const interactions = INTERACTIONS.reduce(
    (total, needle) => total + (code.split(needle).length - 1),
    0,
  );
  if (interactions === 0 && assertions < 2) {
    violations.push(
      `is vacuous: ${assertions} assertion(s) and no interaction with the page — ` +
        'assert something that could independently break, or exercise a control',
    );
  }

  const allowed = new Set(candidates.map(normaliseSelector));
  const seen = new Set<string>();
  for (const call of extractSelectorCalls(code)) {
    const key = normaliseSelector(call);
    if (allowed.has(key) || seen.has(key)) continue;
    seen.add(key);
    violations.push(`uses a selector that is not in the candidate list: ${call}`);
  }

  return [...new Set(violations)];
}

/** Every `getByX(...)` call in the source, with balanced parentheses. */
export function extractSelectorCalls(code: string): string[] {
  const out: string[] = [];
  const pattern = /getBy[A-Z][A-Za-z]*\(/g;

  for (let match = pattern.exec(code); match !== null; match = pattern.exec(code)) {
    const start = match.index;
    const end = matchingParen(code, start + match[0].length - 1);
    if (end < 0) continue;
    out.push(code.slice(start, end + 1));
    pattern.lastIndex = end + 1;
  }
  return out;
}

/** Index of the `)` closing the `(` at `open`, string-aware. Negative if unbalanced. */
function matchingParen(code: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;

  for (let index = open; index < code.length; index += 1) {
    const char = code[index] ?? '';
    if (quote !== null) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Canonical form of a locator expression: whitespace outside string literals is
 * dropped and quotes are normalised, so `getByRole('button', { name: "Save" })`
 * and `getByRole("button",{name:'Save'})` compare equal.
 */
export function normaliseSelector(expression: string): string {
  // A frame-scoped candidate reads `frameLocator('#f').getByRole(...)`, while
  // extractSelectorCalls only ever yields the `getByRole(...)` part. Strip the
  // scope so the two compare equal — the frame prefix is checked separately.
  const scoped = /^frameLocator\((?:'[^']*'|"[^"]*")\)\./.exec(expression);
  if (scoped !== null) expression = expression.slice(scoped[0].length);

  let out = '';
  let quote: string | null = null;

  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index] ?? '';
    if (quote !== null) {
      if (char === '\\') {
        const next = expression[index + 1] ?? '';
        // A quote escaped for the *other* delimiter needs no escape once normalised.
        out += next === '"' || next === "'" ? next : `\\${next}`;
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
        out += "'";
        continue;
      }
      out += char;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += "'";
      continue;
    }
    if (/\s/.test(char)) continue;
    out += char;
  }
  return out;
}

/** Remove `//` and block comments, leaving string literals untouched. */
export function stripComments(source: string): string {
  let out = '';
  let quote: string | null = null;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? '';
    const next = source[index + 1] ?? '';

    if (quote !== null) {
      out += char;
      if (char === '\\') {
        out += next;
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 1;
      out += ' ';
      continue;
    }
    out += char;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Assembly
 * ------------------------------------------------------------------ */

/** Drop ```ts fences a provider added despite being told not to. */
export function stripFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:[A-Za-z]*)\s*\n([\s\S]*?)\n?```$/.exec(trimmed);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  // A stray opening fence with no closing one.
  return trimmed.replace(/^```[A-Za-z]*\s*\n/, '').replace(/\n?```$/, '').trim();
}

/**
 * The `// @generated-start <id>` ... `// @generated-end <id>` region of a model
 * answer. Imports above it are discarded — the file header is written by
 * {@link assembleFile} so every block in a file agrees on it. A missing marker
 * pair is repaired rather than thrown away.
 */
export function extractBlock(source: string, id: string, onLog: LogFn): string {
  const start = source.indexOf(`@generated-start ${id}`);
  const end = source.indexOf(`@generated-end ${id}`);

  if (start >= 0 && end > start) {
    const from = source.lastIndexOf('\n', start) + 1;
    const to = source.indexOf('\n', end);
    return source.slice(from, to < 0 ? source.length : to).trimEnd();
  }

  onLog('warn', `generate: model omitted the @generated markers for "${id}"; wrapping its output`);
  const body = source
    .split('\n')
    .filter((line) => !/^\s*(?:import|export)\b.*\bfrom\b.*;\s*$/.test(line))
    .join('\n')
    .trim();
  return [`// @generated-start ${id}`, body, `// @generated-end ${id}`].join('\n');
}

/** Header imports + generated blocks + an optional record of what was dropped. */
export function assembleFile(
  description: string,
  blocks: readonly string[],
  skipped: readonly SkippedCase[],
  extraImports: readonly string[] = [],
): string {
  const body = blocks.join('\n\n');
  const lines: string[] = [];

  lines.push(`// ${description}`);
  lines.push('// Generated by smart-test-suite. Edits OUTSIDE the @generated markers are preserved.');
  if (body !== '') {
    // `expect` is only imported where the blocks actually call it. Health specs
    // assert through the support module, and an unused import is a compile error
    // under the strict config generated projects get.
    // Matched on the call form, not the bare word: `expectHealthy(...)` and
    // `expectCleanMarkup(...)` come from the health support module and contain
    // "expect" without needing the import.
    if (/\bexpect\s*[.(]/.test(body)) lines.push("import { expect } from '@playwright/test';");
    lines.push(
      body.includes('testdata')
        ? "import { test, testdata } from '../fixtures/testdata.js';"
        : "import { test } from '../fixtures/testdata.js';",
    );
    lines.push(...extraImports);
    lines.push('');
    lines.push(body);
    lines.push('');
  }

  if (skipped.length > 0) {
    lines.push(`// @generated-start ${SKIPPED_BLOCK_ID}`);
    lines.push('// Codegen refused to emit these cases; regenerate or write them by hand:');
    for (const entry of skipped) {
      lines.push(`//   ${entry.id} — ${oneLine(entry.title)} (${oneLine(entry.reason)})`);
    }
    lines.push(`// @generated-end ${SKIPPED_BLOCK_ID}`);
    lines.push('');
  }

  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * Grouping helpers
 * ------------------------------------------------------------------ */

/**
 * A synthetic case for the health battery on one page.
 *
 * The battery is not planned by anybody — it applies to every page by
 * construction — but the renderer takes a {@link TestCase} because that is what
 * carries the marker id, and the marker id is what makes the block re-generatable
 * without clobbering hand edits around it.
 */
export function healthCaseFor(page: PageNode): TestCase {
  const slug =
    page.routePattern
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'root';
  return {
    id: `health-${slug}`,
    title: `${page.title.trim() === '' ? page.routePattern : page.title} loads without errors`,
    category: 'console',
    priority: 'high',
    targetPage: page.routePattern,
    oracle:
      'An uncaught exception, a failed request, a 4xx/5xx, blocked mixed content, a leaked ' +
      'template placeholder or a duplicate DOM id. Each is wrong without reference to any ' +
      'specification, which is why this applies to every page.',
    oracleTier: 'implicit',
    steps: [`Navigate to ${page.routePattern}`],
    assertions: ['No uncaught errors, failed requests, mixed content or malformed output'],
    dataRefs: [],
    mutating: false,
    rationale: 'Implicit oracles: wrong without a specification, so they apply to every page.',
  };
}

/** First path segment of a route pattern: `/products/:id` -> `products`, `/` -> `home`. */
export function routeGroup(routePattern: string): string {
  const first = routePattern.split('/').find((segment) => segment.length > 0 && !segment.startsWith(':'));
  const slug = (first ?? '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return slug === '' ? 'home' : slug;
}

/**
 * The endpoints the plan's API cases talk about. Matching is textual — a case's
 * steps name the path — and falls back to "all of them" when nothing matches, so
 * a vaguely-worded plan still produces API coverage.
 */
export function selectEndpoints(endpoints: readonly ApiEndpoint[], apiCases: readonly TestCase[]): ApiEndpoint[] {
  const haystack = apiCases
    .map((testCase) => [testCase.title, ...testCase.steps, ...testCase.assertions, testCase.rationale].join(' '))
    .join(' ')
    .toLowerCase();

  const matched = endpoints.filter((endpoint) => haystack.includes(endpoint.urlPattern.toLowerCase()));
  return matched.length > 0 ? matched : [...endpoints];
}

/** Endpoints bucketed by the first segment of their path, capped per bucket. */
export function groupEndpoints(
  endpoints: readonly ApiEndpoint[],
  onLog: LogFn,
): Map<string, ApiEndpoint[]> {
  const groups = new Map<string, ApiEndpoint[]>();
  for (const endpoint of endpoints) {
    const key = routeGroup(pathOf(endpoint.urlPattern));
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [endpoint]);
    else bucket.push(endpoint);
  }

  const capped = new Map<string, ApiEndpoint[]>();
  for (const key of [...groups.keys()].sort()) {
    const bucket = groups.get(key) ?? [];
    if (bucket.length > MAX_ENDPOINTS_PER_FILE) {
      onLog('warn', `generate: /${key} has ${bucket.length} endpoints; testing the first ${MAX_ENDPOINTS_PER_FILE}`);
    }
    capped.set(key, bucket.slice(0, MAX_ENDPOINTS_PER_FILE));
  }
  return capped;
}

/** Path portion of a url pattern that may or may not carry an origin. */
function pathOf(urlPattern: string): string {
  if (!/^https?:\/\//i.test(urlPattern)) return urlPattern;
  try {
    return new URL(urlPattern).pathname;
  } catch {
    return urlPattern;
  }
}

/**
 * Plan `dataRefs` name forms by their crawled id (`contact-form`); the fixtures
 * file keys them as identifiers (`contactForm`). Rewrite so prompt 04 sees paths
 * that exist, and drop refs that resolve to nothing.
 */
function resolveDataRefs(testCase: TestCase, data: TestDataSet, onLog: LogFn): string[] {
  const out: string[] = [];
  for (const ref of testCase.dataRefs) {
    const resolved = rewriteDataRef(ref, data);
    if (resolved === null) {
      onLog('warn', `generate: case "${testCase.id}" references fixture "${ref}", which was not generated`);
      continue;
    }
    out.push(resolved);
  }
  return out;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}
