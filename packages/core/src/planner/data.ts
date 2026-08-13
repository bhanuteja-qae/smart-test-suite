import type { LogFn } from '../crawler/crawl.js';
import type { LlmClient } from '../llm/client.js';
import { estimateJsonTokens, summariseForm, type FormSummary } from '../llm/chunk.js';
import { render } from '../llm/prompts.js';
import { TestDataSet, type TestPlan } from '../types/plan.js';
import type { FormModel, SiteInventory } from '../types/site.js';

/**
 * Stage 3: fixture rows for the forms the plan actually touches
 * (prompt `03-generate-testdata.md`).
 *
 * Only referenced forms are sent to the model: a form nothing plans to fill in
 * costs tokens and produces fixtures no spec will ever import. Forms are batched
 * so a form-heavy site stays inside the context budget, one call per batch.
 */

/** Headroom left for the model's own answer — test data is verbose. */
const RESPONSE_RESERVE_TOKENS = 32_000;
/** Headroom for the prompt's fixed instruction text. */
const INSTRUCTION_RESERVE_TOKENS = 8_000;
const MIN_BATCH_BUDGET_TOKENS = 8_000;

/** Categories that imply "fill this page's forms" even without an explicit dataRef. */
const FORM_CATEGORIES = new Set(['form-validation', 'form-submit']);

/** A form plus the route it was found on, as prompt 03 consumes it. */
export interface FormForPrompt extends FormSummary {
  routePattern: string;
}

export async function generateTestData(
  inv: SiteInventory,
  plan: TestPlan,
  llm: LlmClient,
  onLog: LogFn,
): Promise<TestDataSet> {
  const generatedAt = new Date().toISOString();
  const forms = collectReferencedForms(inv, plan, onLog);

  if (forms.length === 0) {
    onLog('info', 'data: no planned case references a form; writing an empty fixture set');
    return { projectId: inv.projectId, generatedAt, forms: [] };
  }

  const budget = Math.max(
    MIN_BATCH_BUDGET_TOKENS,
    llm.config.contextBudget - RESPONSE_RESERVE_TOKENS - INSTRUCTION_RESERVE_TOKENS,
  );
  const batches = batchForms(forms, budget);
  onLog('info', `data: ${forms.length} referenced form(s) across ${batches.length} batch(es)`);

  const wanted = new Set(forms.map((f) => f.id));
  const collected: TestDataSet['forms'] = [];
  const seen = new Set<string>();

  for (const [index, batch] of batches.entries()) {
    const label = `batch ${index + 1}/${batches.length}`;
    onLog('info', `data: ${label} — ${batch.map((f) => f.id).join(', ')}`);

    const prompt = await render('03-generate-testdata', {
      projectId: inv.projectId,
      generatedAt,
      forms: batch,
    });

    const partial = await llm.completeJson([{ role: 'user', content: prompt }], TestDataSet);

    for (const entry of partial.forms) {
      if (!wanted.has(entry.formId)) {
        onLog('warn', `data: ignoring fixtures for unknown form "${entry.formId}"`);
        continue;
      }
      if (seen.has(entry.formId)) {
        onLog('warn', `data: duplicate fixtures for form "${entry.formId}"; keeping the first set`);
        continue;
      }
      seen.add(entry.formId);
      collected.push(entry);
      onLog(
        'info',
        `data: ${entry.formId} — ${entry.valid.length} valid, ${entry.invalid.length} invalid, ${entry.edge.length} edge row(s)`,
      );
    }
  }

  const missing = [...wanted].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    onLog('warn', `data: the model returned no fixtures for: ${missing.join(', ')}`);
  }

  return { projectId: inv.projectId, generatedAt, forms: collected };
}

/**
 * Forms the plan needs data for: anything named by a `dataRefs` entry, plus every
 * form on a page targeted by a form-validation / form-submit case.
 *
 * Form ids are only unique per page (the extractor falls back to `form-0`), but
 * fixtures are keyed by id alone, so the first occurrence of an id wins and later
 * clashes are reported.
 */
export function collectReferencedForms(
  inv: SiteInventory,
  plan: TestPlan,
  onLog: LogFn,
): FormForPrompt[] {
  const byId = new Map<string, { form: FormModel; routePattern: string }>();
  for (const page of inv.pages) {
    for (const form of page.forms) {
      const existing = byId.get(form.id);
      if (existing !== undefined) {
        if (existing.routePattern !== page.routePattern) {
          onLog(
            'warn',
            `data: form id "${form.id}" appears on both ${existing.routePattern} and ${page.routePattern}; ` +
              'fixtures will describe the first one only',
          );
        }
        continue;
      }
      byId.set(form.id, { form, routePattern: page.routePattern });
    }
  }

  const fuzzy = new Map<string, string>();
  for (const id of byId.keys()) fuzzy.set(fuzzyId(id), id);

  const wanted = new Set<string>();
  for (const testCase of plan.cases) {
    for (const ref of testCase.dataRefs) {
      const head = ref.split(/[.[]/, 1)[0] ?? '';
      const resolved = byId.has(head) ? head : fuzzy.get(fuzzyId(head));
      if (resolved === undefined) {
        onLog('warn', `data: case "${testCase.id}" references unknown fixture "${ref}"`);
        continue;
      }
      wanted.add(resolved);
    }

    if (!FORM_CATEGORIES.has(testCase.category)) continue;
    for (const page of inv.pages) {
      if (page.routePattern !== testCase.targetPage) continue;
      for (const form of page.forms) {
        if (byId.get(form.id)?.routePattern === page.routePattern) wanted.add(form.id);
      }
    }
  }

  const out: FormForPrompt[] = [];
  for (const [id, entry] of byId) {
    if (!wanted.has(id)) continue;
    out.push({ ...summariseForm(entry.form), routePattern: entry.routePattern });
  }
  return out;
}

/** Greedy packing: as few calls as possible without ever splitting a form. */
export function batchForms(forms: readonly FormForPrompt[], budget: number): FormForPrompt[][] {
  const batches: FormForPrompt[][] = [];
  let current: FormForPrompt[] = [];
  let used = 0;

  for (const form of forms) {
    const cost = estimateJsonTokens(form);
    if (current.length > 0 && used + cost > budget) {
      batches.push(current);
      current = [];
      used = 0;
    }
    current.push(form);
    used += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** `contact-form`, `contactForm` and `contact_form` all collapse to `contactform`. */
function fuzzyId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '');
}
