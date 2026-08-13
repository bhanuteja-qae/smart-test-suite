import type { LogFn } from '../crawler/crawl.js';
import type { LlmClient } from '../llm/client.js';
import { estimateJsonTokens, summariseInventory, type InventorySummary } from '../llm/chunk.js';
import { render } from '../llm/prompts.js';
import { SiteProfile } from '../types/plan.js';
import type { SiteInventory } from '../types/site.js';

/**
 * Stage 1 of the pipeline: turn a raw crawl inventory into an opinionated
 * profile of the site (prompt `01-analyze-site.md`).
 *
 * One LLM call. The inventory is compacted with {@link summariseInventory} and,
 * if it is still too large for the configured context budget, trimmed
 * shallowest-page-first until it fits — profiling only needs a representative
 * view of the site, not every leaf page.
 */

/** Headroom left for the model's own answer. */
const RESPONSE_RESERVE_TOKENS = 24_000;
/** Headroom for the prompt's fixed instruction text. */
const INSTRUCTION_RESERVE_TOKENS = 8_000;
/** Share of the trimmed budget endpoints may occupy. */
const ENDPOINT_BUDGET_SHARE = 0.25;

export async function analyseSite(
  inv: SiteInventory,
  llm: LlmClient,
  onLog: LogFn,
): Promise<SiteProfile> {
  const budget = Math.max(
    8_000,
    llm.config.contextBudget - RESPONSE_RESERVE_TOKENS - INSTRUCTION_RESERVE_TOKENS,
  );

  const summary = fitSummary(summariseInventory(inv), budget, onLog);
  onLog(
    'info',
    `profile: analysing ${summary.pages.length} page(s) and ${summary.endpoints.length} endpoint(s) ` +
      `(~${estimateJsonTokens(summary)} tokens, budget ${budget})`,
  );

  const prompt = await render('01-analyze-site', {
    seedUrl: inv.seedUrl,
    inventory: summary,
  });

  const profile = await llm.completeJson([{ role: 'user', content: prompt }], SiteProfile);
  const cleaned = dropUnknownRoutes(profile, inv, onLog);

  onLog(
    'info',
    `profile: ${cleaned.siteType} / ${cleaned.domain}; ` +
      `${cleaned.primaryUserJourneys.length} journey(s), ${cleaned.criticalPages.length} critical page(s), ` +
      `${cleaned.riskAreas.length} risk area(s)`,
  );
  return cleaned;
}

/**
 * Shrink an inventory summary until its JSON estimate fits `budget`.
 *
 * Pages are kept shallowest-first (the seed and its immediate neighbours are the
 * ones that define what a site is); endpoints get a fixed share of the budget so
 * a chatty SPA cannot crowd every page out of the prompt.
 */
export function fitSummary(
  summary: InventorySummary,
  budget: number,
  onLog: LogFn,
): InventorySummary {
  if (estimateJsonTokens(summary) <= budget) return summary;

  const skeleton: InventorySummary = { ...summary, pages: [], endpoints: [] };
  let remaining = budget - estimateJsonTokens(skeleton);

  const endpointBudget = Math.max(0, Math.floor(remaining * ENDPOINT_BUDGET_SHARE));
  const endpoints: InventorySummary['endpoints'] = [];
  let endpointUsed = 0;
  for (const endpoint of summary.endpoints) {
    const cost = estimateJsonTokens(endpoint);
    if (endpointUsed + cost > endpointBudget) break;
    endpoints.push(endpoint);
    endpointUsed += cost;
  }
  remaining -= endpointUsed;

  const ordered = [...summary.pages].sort((a, b) => a.depth - b.depth);
  const kept: InventorySummary['pages'] = [];
  let pageUsed = 0;
  for (const page of ordered) {
    const cost = estimateJsonTokens(page);
    if (kept.length > 0 && pageUsed + cost > remaining) continue;
    kept.push(page);
    pageUsed += cost;
  }

  // Restore the inventory's original page order so route ordering stays stable.
  const keptUrls = new Set(kept.map((p) => p.url));
  const pages = summary.pages.filter((p) => keptUrls.has(p.url));

  onLog(
    'warn',
    `profile: inventory exceeds the ${budget}-token budget; trimmed to ${pages.length}/${summary.pages.length} ` +
      `page(s) and ${endpoints.length}/${summary.endpoints.length} endpoint(s)`,
  );
  return { ...summary, pages, endpoints };
}

/**
 * Prompt 01 is told never to invent a route. Models occasionally normalise one
 * anyway (`/product/:id` for `/products/:id`), which would then poison planning,
 * so anything the crawl did not see is dropped here rather than trusted.
 */
function dropUnknownRoutes(profile: SiteProfile, inv: SiteInventory, onLog: LogFn): SiteProfile {
  const known = new Set(inv.pages.map((p) => p.routePattern));
  const dropped = new Set<string>();

  const journeys = profile.primaryUserJourneys.map((journey) => ({
    ...journey,
    pages: journey.pages.filter((route) => {
      if (known.has(route)) return true;
      dropped.add(route);
      return false;
    }),
  }));

  const criticalPages = profile.criticalPages.filter((entry) => {
    if (known.has(entry.routePattern)) return true;
    dropped.add(entry.routePattern);
    return false;
  });

  if (dropped.size > 0) {
    onLog('warn', `profile: dropped ${dropped.size} route(s) not present in the crawl: ${[...dropped].join(', ')}`);
  }
  return { ...profile, primaryUserJourneys: journeys, criticalPages };
}
