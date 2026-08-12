import { z } from 'zod';

/**
 * A locator the crawler proved resolves to exactly one element on the page.
 * `priority` is ascending preference: 1 = getByRole, best. Codegen must never
 * invent a locator that is not in this list.
 */
export const SelectorCandidate = z.object({
  strategy: z.enum(['role', 'label', 'testId', 'placeholder', 'text', 'css']),
  /** Ready-to-paste Playwright expression, e.g. `getByRole('button', { name: 'Sign in' })`. */
  expression: z.string(),
  priority: z.number().int().min(1).max(6),
  /** How many elements it matched during the crawl. Codegen prefers 1. */
  matchCount: z.number().int().min(0),
});
export type SelectorCandidate = z.infer<typeof SelectorCandidate>;

export const FieldModel = z.object({
  name: z.string(),
  label: z.string().nullable(),
  type: z.string(),
  required: z.boolean(),
  placeholder: z.string().nullable(),
  /** Raw HTML validation constraints: pattern, minlength, maxlength, min, max, step. */
  constraints: z.record(z.string()).default({}),
  /** For select/radio/checkbox groups. */
  options: z.array(z.object({ value: z.string(), label: z.string() })).default([]),
  selectors: z.array(SelectorCandidate).default([]),
});
export type FieldModel = z.infer<typeof FieldModel>;

export const FormModel = z.object({
  id: z.string(),
  name: z.string().nullable(),
  action: z.string().nullable(),
  method: z.string().default('get'),
  fields: z.array(FieldModel),
  submit: SelectorCandidate.nullable(),
  /** True if method is not GET — used to gate generation behind allowWrites. */
  mutating: z.boolean(),
});
export type FormModel = z.infer<typeof FormModel>;

export const PageNode = z.object({
  url: z.string().url(),
  /** Path with numeric/uuid segments replaced by :id, for grouping. */
  routePattern: z.string(),
  title: z.string(),
  statusCode: z.number().int(),
  depth: z.number().int().min(0),
  /** Discovered by following a link vs. by hooking History.pushState. */
  discoveredVia: z.enum(['seed', 'link', 'spaRoute', 'sitemap']),
  headings: z.array(z.object({ level: z.number().int().min(1).max(6), text: z.string() })),
  landmarks: z.array(z.string()).default([]),
  forms: z.array(FormModel).default([]),
  /**
   * The selector candidates codegen is allowed to use on this page: headings
   * (the primary assertion targets) plus buttons, links, tabs and dialogs.
   */
  interactive: z.array(SelectorCandidate).default([]),
  outboundLinks: z.array(z.string()).default([]),
  consoleErrors: z.array(z.string()).default([]),
  failedRequests: z.array(z.object({ url: z.string(), status: z.number().int() })).default([]),
  webVitals: z
    .object({ lcpMs: z.number().nullable(), clsScore: z.number().nullable(), ttfbMs: z.number().nullable() })
    .nullable()
    .default(null),
  screenshotPath: z.string().nullable().default(null),
});
export type PageNode = z.infer<typeof PageNode>;

export const ApiEndpoint = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
  /** Path with dynamic segments normalised to :id. */
  urlPattern: z.string(),
  sampleUrl: z.string(),
  /** Where we learned about it. */
  source: z.enum(['networkCapture', 'openapi']),
  requestContentType: z.string().nullable().default(null),
  /** Redacted, shape-only JSON sample. Values replaced with type names. */
  requestShape: z.unknown().nullable().default(null),
  responseStatus: z.number().int().nullable().default(null),
  responseShape: z.unknown().nullable().default(null),
  requiresAuth: z.boolean().default(false),
  /** Non-GET endpoints are only exercised when allowWrites is on. */
  mutating: z.boolean(),
});
export type ApiEndpoint = z.infer<typeof ApiEndpoint>;

export const SiteInventory = z.object({
  projectId: z.string(),
  seedUrl: z.string().url(),
  crawledAt: z.string().datetime(),
  pages: z.array(PageNode),
  endpoints: z.array(ApiEndpoint),
  /** Detected framework/CMS/analytics signals, e.g. "next.js", "react", "wordpress". */
  techSignals: z.array(z.string()).default([]),
  robotsTxtFound: z.boolean().default(false),
  sitemapUrls: z.array(z.string()).default([]),
  openApiSpecUrl: z.string().nullable().default(null),
  stats: z.object({
    pagesVisited: z.number().int(),
    pagesSkipped: z.number().int(),
    durationMs: z.number().int(),
  }),
});
export type SiteInventory = z.infer<typeof SiteInventory>;
