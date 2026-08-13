import { access, mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, ConsoleMessage, Page, Response } from 'playwright';
import type { AuthConfig, CrawlPolicy, PageNode, SiteInventory } from '../types/index.js';
import { ApiCapture } from '../api/capture.js';
import { probeOpenApi } from '../api/openapi.js';
import { extractPage } from '../inventory/extract.js';
import { capturePageState } from '../inventory/state.js';
import { detectAuthFlows } from '../inventory/auth.js';
import { sweepInteractions } from './interact.js';
import { canonicaliseUrl, normaliseRoute } from '../inventory/routes.js';
import { fetchRobots } from './robots.js';
import { createThrottle, sleep } from './throttle.js';

type ContextOptions = NonNullable<Parameters<Browser['newContext']>[0]>;

export type LogFn = (level: string, msg: string) => void;

export interface CrawlOptions {
  seedUrl: string;
  policy: CrawlPolicy;
  auth: AuthConfig;
  projectId: string;
  onLog: LogFn;
  screenshotDir?: string;
}

interface QueueItem {
  url: string;
  depth: number;
  discoveredVia: PageNode['discoveredVia'];
}

interface PageVitals {
  lcpMs: number | null;
  clsScore: number | null;
  ttfbMs: number | null;
}

const MAX_SITEMAPS = 3;
const MAX_SITEMAP_URLS = 200;
const MAX_CONSOLE_ERRORS = 50;
const MAX_FAILED_REQUESTS = 50;
const SETTLE_MS = 400;

/**
 * Breadth-first crawl of a site, producing the inventory the planner and
 * codegen stages consume.
 *
 * The browser is never given credentials it did not need: auth is applied once
 * to the context (storage state or a scripted login) and every page inherits
 * it. MFA is deliberately unsupported — a scripted login that cannot reach its
 * success selector is logged as an error and the crawl continues anonymously.
 */
export async function crawl(opts: CrawlOptions): Promise<SiteInventory> {
  const { seedUrl, policy, auth, projectId, onLog, screenshotDir } = opts;
  const startedAt = Date.now();
  const crawledAt = new Date().toISOString();

  const seed = new URL(seedUrl);
  const origin = seed.origin;
  onLog('info', `crawl: starting at ${seedUrl} (maxDepth=${policy.maxDepth}, maxPages=${policy.maxPages})`);

  // --------------------------------------------------------------- robots.txt
  const robots = await fetchRobots(origin, { userAgent: policy.userAgent });
  if (robots.found) {
    onLog('info', `robots: found, ${robots.sitemaps.length} sitemap directive(s)`);
  } else {
    onLog('debug', 'robots: none found, treating everything as allowed');
  }
  const robotsEnforced = policy.respectRobotsTxt;

  const throttle = createThrottle(policy.requestsPerSecond);
  const excluded = compileExcludes(policy.excludePatterns);

  // ------------------------------------------------------------------ browser
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  /** Set if the crawl loop threw; decided on after cleanup. */
  let aborted: unknown = null;
  const pages: PageNode[] = [];
  const techSignals = new Set<string>();
  const capture = new ApiCapture({ onLog });
  let pagesSkipped = 0;
  let openApiSpecUrl: string | null = null;
  let openApiEndpoints: SiteInventory['endpoints'] = [];
  const sitemapUrls: string[] = [...robots.sitemaps];

  try {
    browser = await chromium.launch({ headless: true });
    context = await createContext(browser, policy, auth, onLog);
    await installInstrumentation(context, policy.discoverSpaRoutes);
    if (auth.mode === 'scripted') {
      await scriptedLogin(context, auth, policy, onLog);
    }

    // -------------------------------------------------------------- BFS queue
    const queue: QueueItem[] = [{ url: canonicaliseUrl(seedUrl), depth: 0, discoveredVia: 'seed' }];
    const enqueued = new Set<string>([canonicaliseUrl(seedUrl)]);

    for (const sitemapUrl of robots.sitemaps.slice(0, MAX_SITEMAPS)) {
      const locations = await fetchSitemapUrls(sitemapUrl, policy.userAgent, onLog);
      for (const location of locations) {
        const key = canonicaliseUrl(location);
        if (enqueued.has(key)) continue;
        if (!isInScope(key, origin, policy)) continue;
        enqueued.add(key);
        queue.push({ url: key, depth: 0, discoveredVia: 'sitemap' });
      }
    }

    let screenshotDirReady = false;

    while (queue.length > 0 && pages.length < policy.maxPages) {
      const item = queue.shift();
      if (item === undefined) break;

      if (item.depth > policy.maxDepth) {
        pagesSkipped += 1;
        continue;
      }
      if (!isInScope(item.url, origin, policy)) {
        pagesSkipped += 1;
        continue;
      }
      if (excluded(item.url)) {
        onLog('debug', `skip (excluded): ${item.url}`);
        pagesSkipped += 1;
        continue;
      }
      if (robotsEnforced && !robots.isAllowed(item.url)) {
        onLog('info', `skip (robots.txt): ${item.url}`);
        pagesSkipped += 1;
        continue;
      }

      await throttle.acquire();
      const visited = await visitPage(context, item, {
        policy,
        capture,
        onLog,
        screenshotDir,
        screenshotIndex: pages.length,
        ensureScreenshotDir: async (dir: string) => {
          if (!screenshotDirReady) {
            await mkdir(dir, { recursive: true });
            screenshotDirReady = true;
          }
        },
      });

      if (visited === null) {
        pagesSkipped += 1;
        continue;
      }

      pages.push(visited.node);
      for (const signal of visited.techSignals) techSignals.add(signal);
      onLog(
        'info',
        `page ${pages.length}/${policy.maxPages} [d${item.depth}] ${visited.node.statusCode} ${item.url}`,
      );

      if (item.depth >= policy.maxDepth) continue;

      const discovered: Array<{ url: string; via: PageNode['discoveredVia'] }> = [
        ...visited.node.outboundLinks.map((url) => ({ url, via: 'link' as const })),
        ...visited.spaRoutes.map((url) => ({ url, via: 'spaRoute' as const })),
      ];
      for (const { url, via } of discovered) {
        const key = canonicaliseUrl(url);
        if (enqueued.has(key)) continue;
        if (!isInScope(key, origin, policy)) continue;
        enqueued.add(key);
        queue.push({ url: key, depth: item.depth + 1, discoveredVia: via });
      }
    }

    if (queue.length > 0) {
      onLog('warn', `crawl: page cap reached, ${queue.length} discovered URL(s) left unvisited`);
      pagesSkipped += queue.length;
    }

    await capture.drain();

    // ------------------------------------------------------------- OpenAPI
    const probe = await probeOpenApi(origin, { userAgent: policy.userAgent, onLog });
    openApiSpecUrl = probe.specUrl;
    openApiEndpoints = probe.endpoints;
  } catch (error) {
    aborted = error;
    onLog('error', `crawl: aborted — ${describeError(error)}`);
  } finally {
    if (context !== null) await context.close().catch(() => undefined);
    if (browser !== null) await browser.close().catch(() => undefined);
  }

  // A crawl that captured nothing produced no usable artifact, so it must fail
  // rather than write an empty inventory that later stages would treat as real.
  // A partial crawl is kept: the pages already captured are worth planning against.
  if (aborted !== null) {
    if (pages.length === 0) throw aborted;
    onLog(
      'warn',
      `crawl: stopped early after an error; keeping the ${pages.length} page(s) already captured`,
    );
  }

  // Reaching the end with nothing captured — every navigation failed, or the seed
  // itself was unreachable — is a failed crawl, not an empty one. Returning here
  // would write an inventory that later stages would treat as a real, empty site.
  if (pages.length === 0) {
    throw new Error(
      `crawl captured no pages from ${seedUrl} (${pagesSkipped} skipped). ` +
        'The seed URL may be unreachable, blocked by robots.txt, or excluded by policy.',
    );
  }

  const endpoints = mergeEndpoints(capture.list(), openApiEndpoints);
  onLog(
    'info',
    `crawl: done — ${pages.length} page(s), ${endpoints.length} endpoint(s), ${pagesSkipped} skipped`,
  );

  return {
    projectId,
    seedUrl,
    crawledAt,
    pages,
    endpoints,
    techSignals: Array.from(techSignals).sort(),
    robotsTxtFound: robots.found,
    sitemapUrls,
    openApiSpecUrl,
    transitions: buildTransitions(pages, onLog),
    authFlows: reportAuthFlows(pages, onLog),
    stats: {
      pagesVisited: pages.length,
      pagesSkipped,
      durationMs: Date.now() - startedAt,
    },
  };
}

// ---------------------------------------------------------------- page visits

interface VisitContext {
  policy: CrawlPolicy;
  capture: ApiCapture;
  onLog: LogFn;
  screenshotDir?: string | undefined;
  screenshotIndex: number;
  ensureScreenshotDir: (dir: string) => Promise<void>;
}

interface VisitResult {
  node: PageNode;
  spaRoutes: string[];
  techSignals: string[];
}

async function visitPage(
  context: BrowserContext,
  item: QueueItem,
  ctx: VisitContext,
): Promise<VisitResult | null> {
  const { policy, onLog } = ctx;
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const failedRequests: Array<{ url: string; status: number }> = [];

  page.on('console', (message: ConsoleMessage) => {
    if (message.type() !== 'error') return;
    if (consoleErrors.length >= MAX_CONSOLE_ERRORS) return;
    const text = message.text().trim();
    if (text.length > 0) consoleErrors.push(text.slice(0, 500));
  });
  page.on('pageerror', (error: Error) => {
    if (consoleErrors.length >= MAX_CONSOLE_ERRORS) return;
    consoleErrors.push(`pageerror: ${error.message}`.slice(0, 500));
  });
  page.on('response', (response: Response) => {
    const status = response.status();
    if (status < 400) return;
    if (failedRequests.length >= MAX_FAILED_REQUESTS) return;
    failedRequests.push({ url: response.url(), status });
  });
  ctx.capture.attach(page);

  try {
    let response: Response | null = null;
    try {
      response = await page.goto(item.url, {
        waitUntil: 'domcontentloaded',
        timeout: policy.navigationTimeoutMs,
      });
    } catch (error) {
      onLog('warn', `nav failed: ${item.url} — ${describeError(error)}`);
      return null;
    }

    if (response !== null) {
      const contentType = (response.headers()['content-type'] ?? '').toLowerCase();
      if (contentType.length > 0 && !contentType.includes('html')) {
        onLog('debug', `skip (not html: ${contentType}): ${item.url}`);
        return null;
      }
    }

    // Let client-side rendering settle before reading the DOM.
    await page
      .waitForLoadState('networkidle', { timeout: Math.min(policy.navigationTimeoutMs, 8_000) })
      .catch(() => undefined);
    await sleep(SETTLE_MS);

    const extracted = await extractPage(page).catch((error: unknown) => {
      onLog('warn', `extract failed: ${item.url} — ${describeError(error)}`);
      return null;
    });
    if (extracted === null) return null;

    const vitals = await readVitals(page);
    const state = await capturePageState(page, context);

    // Observe rather than guess. Off unless the project opted in — this is the
    // only part of the crawl that acts on the site instead of reading it.
    let interactions: PageNode['interactions'] = [];
    if (policy.observeInteractions) {
      interactions = await sweepInteractions({
        page,
        candidates: extracted.interactive,
        isExcluded: (value: string) => policy.excludePatterns.some((pattern) => value.includes(pattern)),
        max: policy.maxInteractionsPerPage,
        onLog,
      }).catch((error: unknown) => {
        onLog('warn', `sweep failed on ${item.url}: ${describeError(error)}`);
        return [];
      });
      const observed = interactions.filter((o) => o.skippedReason === null).length;
      const dialogs = interactions.filter((o) => o.dialog !== null).length;
      const newRequests = interactions.reduce((total, o) => total + o.requests.length, 0);
      onLog(
        'info',
        `sweep: ${observed} control(s) operated, ${dialogs} dialog(s), ${newRequests} click-triggered request(s)`,
      );
    }
    const spaRoutes = policy.discoverSpaRoutes ? await readSpaRoutes(page) : [];

    let screenshotPath: string | null = null;
    if (ctx.screenshotDir !== undefined && ctx.screenshotDir.length > 0) {
      screenshotPath = await captureScreenshot(page, ctx, item.url);
    }

    // `page.url()` is unreliable here: an SPA that calls history.pushState during
    // startup would rewrite it. The response URL is the post-redirect document URL.
    const responseUrl = response === null ? null : response.url();
    const finalUrl = responseUrl !== null && isValidUrl(responseUrl) ? responseUrl : item.url;
    const techSignals = [...extracted.techSignals];
    if (response !== null) {
      const poweredBy = response.headers()['x-powered-by'];
      if (poweredBy !== undefined && poweredBy.length > 0) techSignals.push(`x-powered-by:${poweredBy}`);
    }

    const node: PageNode = {
      url: finalUrl,
      routePattern: normaliseRoute(finalUrl),
      title: extracted.title,
      statusCode: response === null ? 0 : response.status(),
      depth: item.depth,
      discoveredVia: item.discoveredVia,
      headings: extracted.headings,
      sections: extracted.sections,
      state,
      interactions,
      landmarks: extracted.landmarks,
      forms: extracted.forms,
      interactive: extracted.interactive,
      outboundLinks: extracted.links,
      consoleErrors,
      failedRequests,
      webVitals: vitals,
      screenshotPath,
    };
    return { node, spaRoutes, techSignals };
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function captureScreenshot(page: Page, ctx: VisitContext, url: string): Promise<string | null> {
  const dir = ctx.screenshotDir;
  if (dir === undefined) return null;
  try {
    await ctx.ensureScreenshotDir(dir);
    const slug = normaliseRoute(url)
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60);
    const name = `${String(ctx.screenshotIndex).padStart(4, '0')}-${slug.length > 0 ? slug : 'root'}.png`;
    const target = join(dir, name);
    await page.screenshot({ path: target, fullPage: false });
    return target;
  } catch (error) {
    ctx.onLog('warn', `screenshot failed: ${url} — ${describeError(error)}`);
    return null;
  }
}

async function readVitals(page: Page): Promise<PageVitals | null> {
  try {
    return await page.evaluate((): PageVitals | null => {
      const store = (window as unknown as Record<string, unknown>)['__stsVitals'];
      const vitals: PageVitals = { lcpMs: null, clsScore: null, ttfbMs: null };
      if (typeof store === 'object' && store !== null) {
        const record = store as Record<string, unknown>;
        if (typeof record['lcpMs'] === 'number') vitals.lcpMs = record['lcpMs'];
        if (typeof record['clsScore'] === 'number') vitals.clsScore = record['clsScore'];
        if (typeof record['ttfbMs'] === 'number') vitals.ttfbMs = record['ttfbMs'];
      }
      if (vitals.ttfbMs === null) {
        const entries = performance.getEntriesByType('navigation');
        const nav = entries[0];
        if (nav !== undefined && 'responseStart' in nav) {
          const value = (nav as PerformanceNavigationTiming).responseStart;
          if (Number.isFinite(value)) vitals.ttfbMs = Math.round(value);
        }
      }
      if (vitals.lcpMs === null && vitals.clsScore === null && vitals.ttfbMs === null) return null;
      return vitals;
    });
  } catch {
    return null;
  }
}

async function readSpaRoutes(page: Page): Promise<string[]> {
  try {
    return await page.evaluate((): string[] => {
      const store = (window as unknown as Record<string, unknown>)['__stsRoutes'];
      if (!Array.isArray(store)) return [];
      const out: string[] = [];
      for (const value of store) {
        if (typeof value === 'string' && !out.includes(value)) out.push(value);
      }
      return out.slice(0, 100);
    });
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------- browser

async function createContext(
  browser: Browser,
  policy: CrawlPolicy,
  auth: AuthConfig,
  onLog: LogFn,
): Promise<BrowserContext> {
  const options: ContextOptions = {
    userAgent: policy.userAgent,
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: true,
  };

  if (auth.mode === 'storageState') {
    const statePath = isAbsolute(auth.path) ? auth.path : resolve(process.cwd(), auth.path);
    try {
      await access(statePath);
      options.storageState = statePath;
      onLog('info', `auth: using storage state ${statePath}`);
    } catch {
      onLog('error', `auth: storage state not found at ${statePath}, crawling unauthenticated`);
    }
  }

  return browser.newContext(options);
}

/**
 * Installs the in-page instrumentation before any site script runs: Web Vitals
 * collection and (optionally) History API hooks for SPA route discovery.
 */
async function installInstrumentation(context: BrowserContext, discoverSpaRoutes: boolean): Promise<void> {
  await context.addInitScript((hookHistory: boolean) => {
    const win = window as unknown as Record<string, unknown>;
    if (win['__stsInstalled'] === true) return;
    win['__stsInstalled'] = true;

    const vitals: { lcpMs: number | null; clsScore: number | null; ttfbMs: number | null } = {
      lcpMs: null,
      clsScore: null,
      ttfbMs: null,
    };
    win['__stsVitals'] = vitals;

    const observe = (type: string, handler: (entry: PerformanceEntry) => void): void => {
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) handler(entry);
        });
        observer.observe({ type, buffered: true });
      } catch {
        // Entry type unsupported in this browser — skip it.
      }
    };

    observe('largest-contentful-paint', (entry) => {
      vitals.lcpMs = Math.round(entry.startTime);
    });
    observe('layout-shift', (entry) => {
      const shift = entry as unknown as { value?: number; hadRecentInput?: boolean };
      if (shift.hadRecentInput === true) return;
      vitals.clsScore = (vitals.clsScore ?? 0) + (shift.value ?? 0);
    });
    observe('navigation', (entry) => {
      const nav = entry as unknown as { responseStart?: number };
      if (typeof nav.responseStart === 'number') vitals.ttfbMs = Math.round(nav.responseStart);
    });

    if (!hookHistory) return;

    const routes: string[] = [];
    win['__stsRoutes'] = routes;
    const record = (url?: string | URL | null): void => {
      try {
        const resolved = new URL(String(url ?? window.location.href), window.location.href).toString();
        if (routes.length < 200 && !routes.includes(resolved)) routes.push(resolved);
      } catch {
        // Ignore unparseable history entries.
      }
    };

    const originalPush = window.history.pushState.bind(window.history);
    const originalReplace = window.history.replaceState.bind(window.history);
    window.history.pushState = function pushState(data: unknown, unused: string, url?: string | URL | null): void {
      record(url);
      originalPush(data, unused, url);
    };
    window.history.replaceState = function replaceState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      record(url);
      originalReplace(data, unused, url);
    };
    window.addEventListener('popstate', () => {
      record(window.location.href);
    });
  }, discoverSpaRoutes);
}

/**
 * Best-effort scripted login. MFA is not supported: if the success selector
 * never appears we log an error and let the crawl continue unauthenticated.
 */
async function scriptedLogin(
  context: BrowserContext,
  auth: Extract<AuthConfig, { mode: 'scripted' }>,
  policy: CrawlPolicy,
  onLog: LogFn,
): Promise<boolean> {
  const username = process.env[auth.usernameEnv];
  const password = process.env[auth.passwordEnv];
  if (username === undefined || username.length === 0 || password === undefined || password.length === 0) {
    onLog(
      'error',
      `auth: ${auth.usernameEnv}/${auth.passwordEnv} not set in the environment, crawling unauthenticated`,
    );
    return false;
  }

  const page = await context.newPage();
  try {
    await page.goto(auth.loginUrl, { waitUntil: 'domcontentloaded', timeout: policy.navigationTimeoutMs });
    await page.fill(auth.usernameSelector, username, { timeout: 15_000 });
    await page.fill(auth.passwordSelector, password, { timeout: 15_000 });
    await page.click(auth.submitSelector, { timeout: 15_000 });
    await page.waitForSelector(auth.successSelector, { timeout: policy.navigationTimeoutMs });
    onLog('info', 'auth: scripted login succeeded');
    return true;
  } catch (error) {
    onLog(
      'error',
      `auth: scripted login failed (${describeError(error)}). MFA is not supported — use storageState if the ` +
        'site requires a second factor. Continuing unauthenticated.',
    );
    return false;
  } finally {
    await page.close().catch(() => undefined);
  }
}

// --------------------------------------------------------------------- utils

function isValidUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isInScope(url: string, origin: string, policy: CrawlPolicy): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (policy.sameOriginOnly && parsed.origin !== origin) return false;
  return true;
}

/** `['/logout', '/admin/*']` -> a predicate over the URL's path+query. */
function compileExcludes(patterns: string[]): (url: string) => boolean {
  const matchers = patterns
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => {
      if (!pattern.includes('*')) {
        const needle = pattern.toLowerCase();
        return (path: string): boolean => path.toLowerCase().includes(needle);
      }
      const source = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const regex = new RegExp(source, 'i');
      return (path: string): boolean => regex.test(path);
    });

  return (url: string): boolean => {
    let path = url;
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      // Fall back to matching the raw string.
    }
    return matchers.some((matcher) => matcher(path));
  };
}

/** Pulls `<loc>` entries out of a sitemap (or sitemap index), one level deep. */
async function fetchSitemapUrls(sitemapUrl: string, userAgent: string, onLog: LogFn): Promise<string[]> {
  const locations = await readSitemap(sitemapUrl, userAgent);
  if (locations.length === 0) return [];

  const nested = locations.filter((location) => /\.xml(\.gz)?(\?|$)/i.test(location));
  const direct = locations.filter((location) => !nested.includes(location));
  const out = [...direct];
  for (const child of nested.slice(0, MAX_SITEMAPS)) {
    if (out.length >= MAX_SITEMAP_URLS) break;
    out.push(...(await readSitemap(child, userAgent)));
  }
  onLog('debug', `sitemap: ${sitemapUrl} -> ${out.length} url(s)`);
  return out.slice(0, MAX_SITEMAP_URLS);
}

async function readSitemap(url: string, userAgent: string): Promise<string[]> {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': userAgent, accept: 'application/xml,text/xml,*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return [];
    const text = await response.text();
    const out: string[] = [];
    const pattern = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
    let match = pattern.exec(text);
    while (match !== null && out.length < MAX_SITEMAP_URLS) {
      const location = match[1];
      if (location !== undefined) out.push(decodeXmlEntities(location));
      match = pattern.exec(text);
    }
    return out;
  } catch {
    return [];
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Network observations win over spec entries; spec-only endpoints are appended. */
function mergeEndpoints(
  captured: SiteInventory['endpoints'],
  fromSpec: SiteInventory['endpoints'],
): SiteInventory['endpoints'] {
  const byKey = new Map<string, SiteInventory['endpoints'][number]>();
  for (const endpoint of captured) byKey.set(`${endpoint.method} ${endpoint.urlPattern}`, endpoint);
  for (const endpoint of fromSpec) {
    const key = `${endpoint.method} ${endpoint.urlPattern}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, endpoint);
      continue;
    }
    byKey.set(key, {
      ...existing,
      requestContentType: existing.requestContentType ?? endpoint.requestContentType,
      requestShape: existing.requestShape ?? endpoint.requestShape,
      responseShape: existing.responseShape ?? endpoint.responseShape,
      requiresAuth: existing.requiresAuth || endpoint.requiresAuth,
    });
  }
  return Array.from(byKey.values());
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.split('\n')[0] ?? error.message;
  return String(error);
}

/**
 * Navigation edges between the pages that were actually crawled.
 *
 * Two sources, kept distinguishable. Sweep outcomes give edges that were
 * *walked* — a control was clicked and the browser went somewhere. Anchor hrefs
 * give edges that merely *exist*. A planner that treats those alike is guessing
 * with extra steps, so `observed` is on every edge and the prompt is told to
 * trust it.
 *
 * Only edges between crawled pages are kept: a journey through a page nobody
 * inventoried cannot be planned against.
 */
function buildTransitions(pages: readonly PageNode[], onLog: LogFn): SiteInventory['transitions'] {
  const routeOf = new Map<string, string>();
  for (const page of pages) {
    routeOf.set(canonicaliseUrl(page.url), page.routePattern);
  }

  const seen = new Set<string>();
  const transitions: SiteInventory['transitions'] = [];

  const add = (from: string, to: string, viaControl: string, observed: boolean): void => {
    if (from === to) return;
    const key = `${from}->${to}::${viaControl}`;
    if (seen.has(key)) return;
    seen.add(key);
    transitions.push({ from, to, viaControl, observed });
  };

  for (const page of pages) {
    for (const outcome of page.interactions) {
      if (!outcome.urlChanged || outcome.urlAfter === null) continue;
      const to = routeOf.get(canonicaliseUrl(outcome.urlAfter));
      if (to === undefined) continue;
      add(page.routePattern, to, outcome.control, true);
    }
    for (const link of page.outboundLinks) {
      const to = routeOf.get(canonicaliseUrl(link));
      if (to === undefined) continue;
      // An inferred edge adds nothing where the sweep already walked the same
      // hop — it would only dilute the observed evidence with a weaker copy.
      if (transitions.some((t) => t.observed && t.from === page.routePattern && t.to === to)) continue;
      add(page.routePattern, to, `link to ${to}`, false);
    }
  }

  const walked = transitions.filter((t) => t.observed).length;
  if (transitions.length > 0) {
    onLog(
      'info',
      `transitions: ${transitions.length} edge(s) — ${walked} walked during the sweep, ${transitions.length - walked} inferred from links`,
    );
  }
  return transitions;
}

/**
 * Auth forms found during the crawl, logged so the operator sees what the tool
 * believes about a decision that can create real accounts.
 */
function reportAuthFlows(pages: readonly PageNode[], onLog: LogFn): SiteInventory['authFlows'] {
  const flows = detectAuthFlows(pages);
  for (const flow of flows) {
    onLog('info', `auth: ${flow.kind} form on ${flow.routePattern} — ${flow.evidence}`);
  }
  if (flows.length === 0) {
    onLog('debug', 'auth: no login or registration form identified');
  }
  return flows;
}
