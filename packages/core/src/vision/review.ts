import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LogFn } from '../crawler/crawl.js';
import { imagePart, type LlmClient, type LlmContentPart } from '../llm/client.js';
import { render } from '../llm/prompts.js';
import { VisualReport, type VisualPageReview } from '../types/visual.js';
import type { PageNode, SiteInventory } from '../types/site.js';

/**
 * Stage 7: show the model what the page actually looked like.
 *
 * Every other stage in this pipeline works from the DOM. That is the right
 * default — the DOM is precise, cheap and unambiguous — but it cannot see two
 * elements sitting on top of each other, a heading swallowed by an advert, or a
 * form that renders below the fold at every supported width. Those are real
 * defects and they are invisible to a selector.
 *
 * ## The rule this stage exists under
 *
 * **Nothing it produces becomes an assertion.** A model looking at an image and
 * deciding something is wrong is exercising judgement, and every false positive
 * in this project's history came from a judgement that was allowed to fail a
 * build. Where a visual defect *can* be measured — is this control covered, is
 * this text clipped, does the page overflow its viewport — the health battery
 * measures it and asserts on the measurement instead. This stage produces a
 * report a person reads.
 *
 * ## Why it is still worth doing
 *
 * A person skimming forty screenshots misses things by the tenth. A model does
 * not get bored, and it is genuinely good at "the same sidebar is clipped on
 * every page" — the pattern across a set, which is exactly what a human reviewer
 * is worst at and what turns thirty tickets into one cause.
 *
 * ## Grounding
 *
 * The model is handed the crawler's measurements alongside each image and
 * required to label every observation as `measured`, `observed` or `judgement`,
 * quoting the measurement when it claims the first. Without that, a vision model
 * asked "what is wrong with this page" will always find something, and will
 * describe it with exactly as much confidence as a real defect.
 */

export interface VisionOptions {
  /** Root the inventory's `screenshotPath` values are relative to, if they are. */
  dataDir: string;
  /** Screenshots per LLM call. Images are large; a few per call keeps each honest. */
  pagesPerBatch?: number;
  /** Cap on pages reviewed. Unlimited when omitted; whatever is dropped is logged. */
  maxPages?: number;
  /** Viewport the screenshots were taken at. Every judgement is relative to it. */
  viewport?: { width: number; height: number };
}

const DEFAULT_BATCH = 4;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

/**
 * The measurements handed to the model alongside each image.
 *
 * Deliberately small. The point is to give the model enough to *corroborate*
 * what it sees, not to re-send the inventory — a model with the whole DOM in
 * front of it starts describing the DOM instead of the picture.
 */
function measurementsFor(page: PageNode): Record<string, unknown> {
  return {
    routePattern: page.routePattern,
    title: page.title,
    headings: page.headings.slice(0, 12).map((h) => h.text),
    sections: page.sections.slice(0, 8).map((s) => s.heading),
    formCount: page.forms.length,
    interactiveCount: page.interactive.length,
    // The two that matter most for reading a screenshot: what failed to load,
    // and what the layout did while loading.
    brokenOrFailed: [
      ...page.consoleErrors.slice(0, 3).map((e) => `console: ${clip(e)}`),
      ...page.failedRequests.slice(0, 5).map((r) => `${r.status} ${clip(r.url, 100)}`),
    ],
    cumulativeLayoutShift: page.webVitals?.clsScore ?? null,
    largestContentfulPaintMs: page.webVitals?.lcpMs ?? null,
  };
}

function clip(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

/**
 * Resolve a recorded screenshot path against the data directory.
 *
 * Paths in the inventory were written by whichever process ran the crawl, so a
 * run inside Docker records `/data/projects/...` and the same artifact read from
 * a laptop lives somewhere else entirely. Rebasing on the *project* segment
 * rather than trusting the stored prefix is what makes an inventory portable
 * between the two.
 */
export function resolveScreenshot(recorded: string, dataDir: string): string {
  if (recorded.startsWith(dataDir)) return recorded;
  const marker = recorded.replace(/\\/g, '/').indexOf('/projects/');
  if (marker >= 0) return path.join(dataDir, recorded.replace(/\\/g, '/').slice(marker + 1));
  return path.isAbsolute(recorded) ? recorded : path.join(dataDir, recorded);
}

export async function reviewScreenshots(
  inv: SiteInventory,
  llm: LlmClient,
  opts: VisionOptions,
  onLog: LogFn,
): Promise<VisualReport> {
  const generatedAt = new Date().toISOString();
  const viewport = opts.viewport ?? DEFAULT_VIEWPORT;
  const batchSize = Math.max(1, opts.pagesPerBatch ?? DEFAULT_BATCH);

  // One page per route: nine `/books?book=<isbn>` detail pages look identical and
  // reviewing all nine spends nine images to learn one thing.
  const byRoute = new Map<string, PageNode>();
  for (const page of inv.pages) {
    if (page.screenshotPath !== null && !byRoute.has(page.routePattern)) byRoute.set(page.routePattern, page);
  }

  let candidates = [...byRoute.values()];
  const withoutShots = inv.pages.length - candidates.length;
  if (withoutShots > 0) {
    onLog('info', `vision: ${withoutShots} page(s) skipped — duplicate route or no screenshot recorded`);
  }
  if (opts.maxPages !== undefined && candidates.length > opts.maxPages) {
    // Never silently truncate coverage: a report that dropped half the site
    // while reading as though it covered everything is worse than no report.
    onLog('warn', `vision: reviewing the first ${opts.maxPages} of ${candidates.length} page(s); the rest are NOT covered`);
    candidates = candidates.slice(0, opts.maxPages);
  }

  if (candidates.length === 0) {
    onLog('warn', 'vision: no screenshots to review');
    return VisualReport.parse({ projectId: inv.projectId, generatedAt, model: llm.config.model, viewport, pages: [] });
  }

  const origin = originOf(inv.seedUrl);
  const reviews: VisualPageReview[] = [];
  const patterns: string[] = [];

  for (let index = 0; index < candidates.length; index += batchSize) {
    const batch = candidates.slice(index, index + batchSize);
    const label = `batch ${Math.floor(index / batchSize) + 1}/${Math.ceil(candidates.length / batchSize)}`;

    const loaded: Array<{ page: PageNode; bytes: Uint8Array; file: string }> = [];
    for (const page of batch) {
      const file = resolveScreenshot(page.screenshotPath ?? '', opts.dataDir);
      try {
        loaded.push({ page, bytes: await readFile(file), file });
      } catch (error) {
        // A missing image is worth a line in the log, not a dead stage.
        onLog('warn', `vision: cannot read ${file} for ${page.routePattern} — ${describe(error)}`);
      }
    }
    if (loaded.length === 0) continue;

    const instructions = await render('07-visual-review', {
      projectId: inv.projectId,
      generatedAt,
      model: llm.config.model,
      origin,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      pages: loaded.map(({ page }) => ({
        ...measurementsFor(page),
        screenshotPath: page.screenshotPath,
      })),
    });

    // Interleave: a caption naming the route immediately before each image, so a
    // batch of four screenshots cannot be attributed to the wrong page. Sending
    // the images as an undifferentiated block is how a review ends up describing
    // page three's advert on page one.
    const content: LlmContentPart[] = [{ type: 'text', text: instructions }];
    for (const { page, bytes } of loaded) {
      content.push({
        type: 'text',
        text: `\n--- The next image is ${page.routePattern} (screenshotPath: ${page.screenshotPath}) ---`,
      });
      content.push(imagePart(bytes));
    }

    onLog('info', `vision: ${label} — ${loaded.length} screenshot(s), ${totalKb(loaded)}kB of image`);

    try {
      const partial = await llm.completeJson([{ role: 'user', content }], VisualReport);
      const known = new Set(loaded.map(({ page }) => page.routePattern));
      for (const review of partial.pages) {
        if (!known.has(review.routePattern)) {
          onLog('warn', `vision: dropping review for ${review.routePattern} — not a page in this batch`);
          continue;
        }
        reviews.push(review);
      }
      patterns.push(...partial.siteWidePatterns);
      onLog('info', `vision: ${label} produced ${partial.pages.length} page review(s)`);
    } catch (error) {
      // One bad batch must not cost the whole report. Vision support varies by
      // provider and a model that cannot see images fails here, loudly, rather
      // than silently returning prose about nothing.
      onLog('warn', `vision: ${label} failed — ${describe(error)}`);
    }
  }

  const measured = reviews.flatMap((r) => r.observations).filter((o) => o.evidence === 'measured').length;
  const observed = reviews.flatMap((r) => r.observations).filter((o) => o.evidence === 'observed').length;
  const judged = reviews.flatMap((r) => r.observations).filter((o) => o.evidence === 'judgement').length;
  onLog(
    'info',
    `vision: ${reviews.length} page(s) reviewed — ${measured} measured, ${observed} observed, ${judged} judgement. ` +
      'Advisory only; none of this fails a build.',
  );

  return VisualReport.parse({
    projectId: inv.projectId,
    generatedAt,
    model: llm.config.model,
    viewport,
    pages: reviews,
    siteWidePatterns: dedupe(patterns),
  });
}

function totalKb(loaded: ReadonlyArray<{ bytes: Uint8Array }>): number {
  return Math.round(loaded.reduce((sum, item) => sum + item.bytes.byteLength, 0) / 1024);
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim().toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
