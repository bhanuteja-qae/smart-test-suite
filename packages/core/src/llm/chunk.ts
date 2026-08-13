import { splitEndpoints } from '../api/firstparty.js';
import type { ApiEndpoint, FieldModel, FormModel, PageNode, SelectorCandidate, SiteInventory } from '../types/site.js';

/**
 * Token budgeting and inventory compaction.
 *
 * Everything here is heuristic: the point is to keep a prompt comfortably under a
 * provider's context window without pulling in a tokenizer dependency.
 */

/**
 * Bytes-per-token approximation.
 *
 * English prose on BPE tokenizers (cl100k/o200k and the Llama family) averages
 * ~4 characters per token; JSON with lots of punctuation and short keys is denser,
 * closer to ~3. We use 4 and treat the result as a lower bound, which is why
 * callers should leave headroom (the pipeline budgets against `contextBudget`,
 * which is itself well under the model's real window).
 */
export const CHARS_PER_TOKEN = 4;

/** Approximate token count of a string. Never returns a negative number. */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Approximate token count of a value once serialised as compact JSON. */
export function estimateJsonTokens(value: unknown): number {
  try {
    return estimateTokens(JSON.stringify(value) ?? '');
  } catch {
    return estimateTokens(String(value));
  }
}

/**
 * Split pages across as few LLM calls as possible without ever splitting a page.
 *
 * Cost is the page's compact-JSON token estimate. A single page larger than the
 * budget is not droppable, so it is emitted alone in its own chunk — the caller is
 * responsible for summarising harder if that is still too big.
 *
 * Returns `[]` for an empty input.
 */
export function chunkPages(
  pages: readonly PageNode[],
  budget: number,
  costOf: (page: PageNode) => number = estimateJsonTokens,
): PageNode[][] {
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new RangeError(`chunkPages budget must be a positive number, got ${budget}`);
  }
  if (pages.length === 0) return [];

  const chunks: PageNode[][] = [];
  let current: PageNode[] = [];
  let used = 0;

  for (const page of pages) {
    const cost = costOf(page);
    if (current.length > 0 && used + cost > budget) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(page);
    used += cost;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/* ------------------------------------------------------------------ *
 * Compaction
 * ------------------------------------------------------------------ */

/**
 * Compaction caps.
 *
 * These were originally set for a 100k context on a paid provider, and they were
 * costing accuracy rather than saving money. Three concrete failures traced back
 * here: a page whose fourteenth interactive control was the one under test had it
 * clipped away; a select with more than twelve options was described as if the
 * thirteenth did not exist; and 120-character clipping cut section prose off
 * mid-sentence exactly where it explained the behaviour worth testing.
 *
 * The models this runs against have million-token windows. Starving them of the
 * page's own facts to save a few thousand tokens is a bad trade — the failure
 * mode of an under-informed model is a *plausible guess*, which is the single
 * most expensive kind of output this tool can produce. Cap generously; the
 * chunker still guarantees the prompt fits.
 */

/** Headings kept per page in the compact summary. */
const MAX_HEADINGS = 60;
/** Interactive locators kept per page. */
const MAX_INTERACTIVE = 80;
/** Select/radio options kept per field. */
const MAX_OPTIONS = 60;
/** Selector candidates kept per element, best priority first. */
const MAX_SELECTORS = 6;
/** Character cap on any single free-text value we forward to the model. */
const MAX_TEXT = 400;

export interface HeadingSummary {
  level: number;
  text: string;
}

export interface PageSummary {
  url: string;
  routePattern: string;
  title: string;
  statusCode: number;
  depth: number;
  discoveredVia: PageNode['discoveredVia'];
  headings: HeadingSummary[];
  /**
   * What the page says about itself. Clipped hard here; `PageDetail` carries the
   * full text for the pages the planner actually works on.
   */
  sections: Array<{ heading: string; text: string }>;
  /** ARIA landmarks — the closest thing the crawler records to "nav". */
  landmarks: string[];
  formCount: number;
  mutatingFormCount: number;
  interactiveCount: number;
  consoleErrorCount: number;
  failedRequestCount: number;
}

export interface EndpointSummary {
  method: ApiEndpoint['method'];
  urlPattern: string;
  source: ApiEndpoint['source'];
  requiresAuth: boolean;
  mutating: boolean;
  responseStatus: number | null;
}

export interface InventorySummary {
  projectId: string;
  seedUrl: string;
  crawledAt: string;
  techSignals: string[];
  robotsTxtFound: boolean;
  openApiSpecUrl: string | null;
  sitemapUrlCount: number;
  stats: SiteInventory['stats'];
  totals: {
    pages: number;
    forms: number;
    mutatingForms: number;
    endpoints: number;
    mutatingEndpoints: number;
    pagesWithConsoleErrors: number;
  };
  pages: PageSummary[];
  endpoints: EndpointSummary[];
  /**
   * Navigation edges. `observed` edges were walked by the sweep; the rest were
   * inferred from hrefs. A multi-step journey planned along observed edges is
   * grounded; one planned along inferred edges is a hypothesis.
   */
  transitions: Array<{ from: string; to: string; via: string; observed: boolean }>;
}

/**
 * The compact form prompt 01 consumes: urls, titles, headings, landmarks, form
 * counts, tech signals and endpoint patterns. Deliberately drops selectors,
 * screenshots, web vitals and outbound link lists — prompt 01 profiles the site,
 * it does not write code.
 */
export function summariseInventory(inv: SiteInventory): InventorySummary {
  const forms = inv.pages.flatMap((p) => p.forms);
  return {
    projectId: inv.projectId,
    seedUrl: inv.seedUrl,
    crawledAt: inv.crawledAt,
    techSignals: inv.techSignals,
    robotsTxtFound: inv.robotsTxtFound,
    openApiSpecUrl: inv.openApiSpecUrl,
    sitemapUrlCount: inv.sitemapUrls.length,
    stats: inv.stats,
    totals: {
      pages: inv.pages.length,
      forms: forms.length,
      mutatingForms: forms.filter((f) => f.mutating).length,
      endpoints: inv.endpoints.length,
      mutatingEndpoints: inv.endpoints.filter((e) => e.mutating).length,
      pagesWithConsoleErrors: inv.pages.filter((p) => p.consoleErrors.length > 0).length,
    },
    pages: inv.pages.map(summarisePage),
    // First-party only. Network capture sees every request the browser makes,
    // and on an ad-supported site that is overwhelmingly not the site — telling
    // the profiler that demoqa exposes `/gampad/ads` is simply false.
    endpoints: splitEndpoints(inv).firstParty.map(summariseEndpoint),
    // Observed edges first: they are the ones worth planning a journey along.
    transitions: [...inv.transitions]
      .sort((a, b) => Number(b.observed) - Number(a.observed))
      .slice(0, 200)
      .map((t) => ({ from: t.from, to: t.to, via: clip(t.viaControl, 80), observed: t.observed })),
  };
}

export function summarisePage(page: PageNode): PageSummary {
  return {
    url: page.url,
    routePattern: page.routePattern,
    title: clip(page.title),
    statusCode: page.statusCode,
    depth: page.depth,
    discoveredVia: page.discoveredVia,
    headings: page.headings.slice(0, MAX_HEADINGS).map((h) => ({ level: h.level, text: clip(h.text) })),
    sections: page.sections
      .filter((s) => s.text.length > 0)
      .slice(0, 24)
      .map((s) => ({ heading: clip(s.heading, 160), text: clip(s.text, 400) })),
    landmarks: page.landmarks,
    formCount: page.forms.length,
    mutatingFormCount: page.forms.filter((f) => f.mutating).length,
    interactiveCount: page.interactive.length,
    consoleErrorCount: page.consoleErrors.length,
    failedRequestCount: page.failedRequests.length,
  };
}

export function summariseEndpoint(endpoint: ApiEndpoint): EndpointSummary {
  return {
    method: endpoint.method,
    urlPattern: endpoint.urlPattern,
    source: endpoint.source,
    requiresAuth: endpoint.requiresAuth,
    mutating: endpoint.mutating,
    responseStatus: endpoint.responseStatus,
  };
}

export interface SelectorSummary {
  strategy: SelectorCandidate['strategy'];
  expression: string;
  priority: number;
  matchCount: number;
}

export interface FieldSummary {
  name: string;
  label: string | null;
  type: string;
  required: boolean;
  placeholder: string | null;
  constraints: Record<string, string>;
  options: { value: string; label: string }[];
  selectors: SelectorSummary[];
}

export interface FormSummary {
  id: string;
  name: string | null;
  action: string | null;
  method: string;
  mutating: boolean;
  submit: SelectorSummary | null;
  fields: FieldSummary[];
}

export interface PageDetail extends PageSummary {
  /** Full prose per heading, not the clipped form carried by PageSummary. */
  sections: Array<{ heading: string; text: string }>;
  /** localStorage keys present after load, with value shapes. */
  storageKeys: string[];
  /** ARIA tree lines carrying assertable state (pressed, checked, expanded…). */
  ariaState: string[];
  /** What was observed when controls were operated. Empty unless the sweep ran. */
  observed: string[];
  forms: FormSummary[];
  interactive: SelectorSummary[];
  consoleErrors: string[];
}

/**
 * Per-page detail for prompt 02 (planning) and prompt 04 (UI codegen): the compact
 * summary plus forms, fields and the ranked selector candidates codegen is allowed
 * to use. Selectors are sorted best-first and capped so one page cannot dominate
 * the prompt.
 */
/**
 * Lines of the ARIA tree that carry assertable state.
 *
 * The full snapshot is large and largely duplicates the section prose, so the
 * planner never sees it. What it does need is which controls have a toggleable
 * accessibility state — that is what makes `toHaveAttribute('aria-pressed', …)`
 * a meaningful assertion rather than a guess.
 */
function ariaStateLines(snapshot: string | null, limit = 80): string[] {
  if (snapshot === null) return [];
  const out: string[] = [];
  for (const line of snapshot.split('\n')) {
    if (out.length >= limit) break;
    // `level` is deliberately excluded: a heading level is structure, not a state
    // that toggles, and including it buried the real signal in heading noise.
    if (/\[(pressed|checked|expanded|selected|disabled)\b[^\]]*\]/.test(line)) {
      out.push(clip(line.trim(), 300));
    }
  }
  return out;
}

/**
 * Detail level for a page in the planning prompt.
 *
 * `full` carries prose, ARIA state, storage keys and the whole selector
 * catalogue; `thin` carries structure and counts only. Sections #1 and #2 grew
 * the per-page payload substantially, and every remaining v0.2 item grows it
 * further — sending every page at full detail stops fitting long before a
 * hundred-page site.
 *
 * The profile already names the pages that matter (`criticalPages`), so that
 * judgement is what decides who gets the budget.
 */
export type DetailLevel = 'full' | 'thin';

/** Structure and counts, without the expensive parts. */
export function summarisePageThin(page: PageNode): PageDetail {
  return {
    ...summarisePage(page),
    sections: page.sections.slice(0, 10).map((s) => ({ heading: clip(s.heading, 120), text: clip(s.text, 240) })),
    storageKeys: [],
    ariaState: [],
    observed: [],
    // Forms still matter for deciding *whether* a page is worth planning against,
    // but their fields and per-field selectors are the bulk of the cost.
    forms: page.forms.map((form) => ({
      ...summariseForm(form),
      fields: [],
    })),
    interactive: bestSelectors(page.interactive, 20),
    consoleErrors: page.consoleErrors.slice(0, 5).map((e) => clip(e, 240)),
  };
}

/**
 * Observed interaction outcomes, as sentences a model can act on.
 *
 * This is the antidote to the tool's defining failure. Rather than inviting a
 * guess about what a control does, state what it was seen to do — including the
 * settle time, which is the difference between a reliable assertion and a flaky
 * one.
 */
function describeInteractions(page: PageNode, limit = 60): string[] {
  const out: string[] = [];
  for (const outcome of page.interactions) {
    if (out.length >= limit) break;
    if (outcome.skippedReason !== null) continue;

    const facts: string[] = [];
    if (outcome.urlChanged && outcome.urlAfter !== null) facts.push(`navigates to ${outcome.urlAfter}`);
    if (outcome.dialog !== null) {
      facts.push(`opens a native ${outcome.dialog.type} saying "${clip(outcome.dialog.message, 200)}"`);
    }
    if (outcome.appeared.length > 0) facts.push(`reveals ${outcome.appeared.slice(0, 12).join(', ')}`);
    if (outcome.disappeared.length > 0) facts.push(`removes ${outcome.disappeared.slice(0, 10).join(', ')}`);
    if (outcome.requests.length > 0) facts.push(`triggers ${outcome.requests.slice(0, 8).join(', ')}`);
    // The message matters: an interaction that logs an error is a defect the
    // generator should assert on, and "logs a console error" is not enough to
    // write that assertion from.
    if (outcome.consoleErrors.length > 0) {
      facts.push(`logs console error(s): ${outcome.consoleErrors.slice(0, 3).map((e) => clip(e, 160)).join(' | ')}`);
    }
    if (facts.length === 0) facts.push('produces no observable change');
    if (outcome.settleMs !== null && outcome.settleMs > 400) facts.push(`settles after ~${outcome.settleMs}ms`);

    out.push(`${outcome.control} → ${facts.join('; ')}`);
  }
  return out;
}

export function summarisePageDetail(page: PageNode): PageDetail {
  return {
    ...summarisePage(page),
    // Full prose here, not the clipped form: this is what the planner reads when
    // deciding what a section is for.
    sections: page.sections.map((s) => ({ heading: clip(s.heading, 200), text: clip(s.text, 1_500) })),
    storageKeys: (page.state?.localStorageKeys ?? []).slice(0, 40).map((k) => `${k.key} (${k.type})`),
    ariaState: ariaStateLines(page.state?.ariaSnapshot ?? null),
    observed: describeInteractions(page),
    forms: page.forms.map(summariseForm),
    interactive: bestSelectors(page.interactive, MAX_INTERACTIVE),
    consoleErrors: page.consoleErrors.slice(0, 25).map((e) => clip(e, 400)),
  };
}

export function summariseForm(form: FormModel): FormSummary {
  return {
    id: form.id,
    name: form.name,
    action: form.action,
    method: form.method,
    mutating: form.mutating,
    submit: form.submit === null ? null : summariseSelector(form.submit),
    fields: form.fields.map(summariseField),
  };
}

export function summariseField(field: FieldModel): FieldSummary {
  return {
    name: field.name,
    label: field.label === null ? null : clip(field.label),
    type: field.type,
    required: field.required,
    placeholder: field.placeholder === null ? null : clip(field.placeholder),
    constraints: field.constraints,
    options: field.options.slice(0, MAX_OPTIONS).map((o) => ({ value: clip(o.value), label: clip(o.label) })),
    selectors: bestSelectors(field.selectors, MAX_SELECTORS),
  };
}

/** Lowest `priority` first (1 = getByRole), then fewest matches (1 is ideal). */
export function bestSelectors(candidates: readonly SelectorCandidate[], limit = MAX_SELECTORS): SelectorSummary[] {
  return [...candidates]
    .sort((a, b) => a.priority - b.priority || a.matchCount - b.matchCount)
    .slice(0, limit)
    .map(summariseSelector);
}

function summariseSelector(candidate: SelectorCandidate): SelectorSummary {
  return {
    strategy: candidate.strategy,
    // A candidate inside an iframe is only reachable through frame scoping, so
    // the catalogue carries the full chain codegen must write.
    expression:
      candidate.frame === null ? candidate.expression : `${candidate.frame}.${candidate.expression}`,
    priority: candidate.priority,
    matchCount: candidate.matchCount,
  };
}

/**
 * Every selector expression on a page, deduplicated — the "candidate list" prompts
 * 04 and 06 are forbidden from straying outside.
 */
export function selectorCatalogue(page: PageNode): string[] {
  const seen = new Set<string>();
  // Scoped form, not the bare expression: a candidate inside an iframe is not
  // reachable from `page`, so the catalogue must carry the chain codegen writes.
  // The validator strips the frameLocator prefix again when comparing.
  const scoped = (candidate: SelectorCandidate): string =>
    candidate.frame === null ? candidate.expression : `${candidate.frame}.${candidate.expression}`;

  for (const candidate of page.interactive) seen.add(scoped(candidate));
  for (const form of page.forms) {
    if (form.submit !== null) seen.add(scoped(form.submit));
    for (const field of form.fields) {
      for (const candidate of field.selectors) seen.add(scoped(candidate));
    }
  }
  return [...seen];
}

function clip(text: string, max = MAX_TEXT): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}...`;
}
