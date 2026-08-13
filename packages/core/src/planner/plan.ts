import type { LogFn } from '../crawler/crawl.js';
import type { LlmClient } from '../llm/client.js';
import { chunkPages, estimateJsonTokens, summarisePageDetail, summarisePageThin } from '../llm/chunk.js';
import { render } from '../llm/prompts.js';
import { TestPlan, type SiteProfile, type TestCase } from '../types/plan.js';
import type { PageNode, SiteInventory } from '../types/site.js';

/**
 * Stage 2: decide what is worth testing (prompt `02-plan-testcases.md`).
 *
 * The inventory is batched with {@link chunkPages} so a large crawl never
 * overflows the context budget, one LLM call per batch. Per-batch plans are
 * merged into a single {@link TestPlan}: case ids are made unique, cases that
 * target a route the crawl never saw are demoted to `outOfScope`, and
 * `outOfScope` entries are de-duplicated.
 *
 * `allowWrites` is passed through to the prompt but never filters the plan:
 * mutating cases stay in it and are emitted as `test.skip(!allowWrites, ...)`
 * by codegen, so turning writes on later needs no re-plan.
 */

export interface PlanOptions {
  /** Whether this project is allowed to submit forms / issue non-GET requests. */
  allowWrites: boolean;
}

/** Headroom left for the model's own answer. */
const RESPONSE_RESERVE_TOKENS = 32_000;
/** Headroom for the prompt's fixed instruction text. */
const INSTRUCTION_RESERVE_TOKENS = 8_000;
/** Never batch below this, however small the configured budget is. */
const MIN_CHUNK_BUDGET_TOKENS = 8_000;

export async function planTests(
  inv: SiteInventory,
  profile: SiteProfile,
  llm: LlmClient,
  opts: PlanOptions,
  onLog: LogFn,
): Promise<TestPlan> {
  const generatedAt = new Date().toISOString();

  if (inv.pages.length === 0) {
    onLog('warn', 'plan: inventory contains no pages; nothing to plan');
    return {
      projectId: inv.projectId,
      generatedAt,
      model: llm.config.model,
      cases: [],
      outOfScope: [{ item: 'every page', reason: 'The crawl produced an empty inventory.' }],
    };
  }

  const budget = chunkBudget(llm.config.contextBudget, profile);
  // Tiered detail. The profile already decided which pages matter; only those get
  // the expensive payload (prose, ARIA state, storage, the full selector
  // catalogue). Everything else is sent thin, so a large site still fits.
  const critical = new Set(profile.criticalPages.map((p) => p.routePattern));
  for (const journey of profile.primaryUserJourneys) {
    for (const route of journey.pages) critical.add(route);
  }
  const detailFor = (page: PageNode) =>
    critical.has(page.routePattern) ? summarisePageDetail(page) : summarisePageThin(page);

  const fullCount = inv.pages.filter((page) => critical.has(page.routePattern)).length;
  onLog(
    'info',
    `plan: ${fullCount} page(s) at full detail, ${inv.pages.length - fullCount} thin ` +
      '(critical pages and journey steps get the budget)',
  );

  const chunks = chunkPages(inv.pages, budget, (page: PageNode) => estimateJsonTokens(detailFor(page)));
  onLog(
    'info',
    `plan: ${inv.pages.length} page(s) across ${chunks.length} batch(es) ` +
      `(budget ${budget} tokens, allowWrites=${String(opts.allowWrites)})`,
  );

  const cases: TestCase[] = [];
  const outOfScope: TestPlan['outOfScope'] = [];
  const usedIds = new Set<string>();
  const knownRoutes = new Set(inv.pages.map((p) => p.routePattern));

  for (const [index, chunk] of chunks.entries()) {
    const label = `batch ${index + 1}/${chunks.length}`;
    onLog('info', `plan: ${label} — ${chunk.length} page(s)`);

    const prompt = await render('02-plan-testcases', {
      projectId: inv.projectId,
      generatedAt,
      model: llm.config.model,
      allowWrites: opts.allowWrites,
      siteProfile: profile,
      pages: chunk.map(detailFor),
      transitions: inv.transitions
        .filter((t) => chunk.some((page) => page.routePattern === t.from))
        .slice(0, 40),
    });

    const partial = await llm.completeJson([{ role: 'user', content: prompt }], TestPlan);

    for (const testCase of partial.cases) {
      if (!knownRoutes.has(testCase.targetPage)) {
        onLog(
          'warn',
          `plan: dropping case "${testCase.id}" — targetPage ${testCase.targetPage} is not in the inventory`,
        );
        outOfScope.push({
          item: testCase.title,
          reason: `Planned against ${testCase.targetPage}, a route the crawl never saw.`,
        });
        continue;
      }
      // A case whose oracle is an opinion cannot be a passing or failing test.
      // Every confidently-wrong assertion this tool has shipped was one of these:
      // the model knew what it *thought* should happen, had never seen it happen,
      // and wrote the assertion anyway. Asking it to name the oracle turns that
      // from something discovered in a failing run into something rejected here.
      if (testCase.oracleTier === 'judgement') {
        onLog('info', `plan: routing "${testCase.id}" to outOfScope — its oracle is a judgement, not an observable`);
        outOfScope.push({
          item: testCase.title,
          reason:
            testCase.oracle.trim() === ''
              ? 'Needs a human to decide whether the behaviour is correct; no observable settles it.'
              : `Needs human judgement: ${testCase.oracle}`,
        });
        continue;
      }

      const id = uniqueId(testCase.id, usedIds, cases.length);
      if (id !== testCase.id) {
        onLog('warn', `plan: case id "${testCase.id}" already used; renumbered to "${id}"`);
      }
      // FormModel.mutating is derived from the HTTP method, so a GET form counted
      // as non-mutating and its generated test bypassed the allowWrites gate
      // entirely — it submitted to a live site with writes disabled. Submission is
      // submission regardless of verb.
      const mutating = testCase.mutating || testCase.category === 'form-submit';
      if (mutating && !testCase.mutating) {
        onLog('debug', `plan: marking "${id}" mutating — form-submit cases always are`);
      }
      cases.push({ ...testCase, id, mutating });
    }

    outOfScope.push(...partial.outOfScope);
    onLog('info', `plan: ${label} produced ${partial.cases.length} case(s)`);
  }

  const merged: TestPlan = {
    projectId: inv.projectId,
    generatedAt,
    model: llm.config.model,
    cases,
    outOfScope: dedupeOutOfScope(outOfScope),
  };

  const mutating = cases.filter((c) => c.mutating).length;
  const implicit = cases.filter((c) => c.oracleTier === 'implicit').length;
  const derived = cases.filter((c) => c.oracleTier === 'derived').length;
  const declared = cases.filter((c) => c.oracleTier === 'declared').length;
  onLog(
    'info',
    `plan: ${cases.length} case(s) total (${mutating} mutating${opts.allowWrites ? '' : ', all will be skipped'}), ` +
      `${merged.outOfScope.length} out-of-scope note(s)`,
  );
  onLog(
    'info',
    `plan: oracles — ${implicit} implicit, ${derived} derived, ${declared} declared. ` +
      'Declared cases assume a fact nobody supplied; treat their verdicts as provisional.',
  );
  if (declared > cases.length / 2 && cases.length > 0) {
    onLog(
      'warn',
      'plan: over half the cases rest on an assumed business rule. Expect false failures until those rules are confirmed.',
    );
  }
  return merged;
}

/** Per-batch page budget: the context budget minus profile, instructions and answer. */
export function chunkBudget(contextBudget: number, profile: SiteProfile): number {
  const overhead = estimateJsonTokens(profile) + RESPONSE_RESERVE_TOKENS + INSTRUCTION_RESERVE_TOKENS;
  return Math.max(MIN_CHUNK_BUDGET_TOKENS, contextBudget - overhead);
}

/**
 * Case ids delimit generated code blocks, so a collision across batches would
 * make one block overwrite another. Collisions get a `-2`, `-3`, ... suffix;
 * an unusable id is replaced with a positional one.
 */
function uniqueId(raw: string, used: Set<string>, index: number): string {
  const base = slugify(raw) || `case-${index + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function slugify(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function dedupeOutOfScope(entries: TestPlan['outOfScope']): TestPlan['outOfScope'] {
  const seen = new Set<string>();
  const out: TestPlan['outOfScope'] = [];
  for (const entry of entries) {
    const key = `${entry.item.trim().toLowerCase()}::${entry.reason.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}
