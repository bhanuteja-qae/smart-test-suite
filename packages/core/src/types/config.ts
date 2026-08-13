import { z } from 'zod';

/** OpenAI-compatible provider config. OpenRouter, Groq, OpenAI, Together, Ollama. */
export const LlmConfig = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  model: z.string().min(1),
  /**
   * Max prompt tokens before the planner chunks the inventory across calls.
   *
   * Defaults high on purpose. Every model this is realistically pointed at has a
   * window measured in hundreds of thousands of tokens, and the cost of batching
   * is not money — it is that each batch is a separate call with no memory of the
   * others, so a plan split across four batches cannot reason about the site as a
   * whole. Fewer, larger calls produce better plans. Lower it only for a provider
   * that genuinely has a small window.
   */
  contextBudget: z.number().int().positive().default(600_000),
  /**
   * Provider `max_tokens` for every call.
   *
   * On reasoning models this covers thinking tokens as well as the answer, so a
   * tight value does not merely truncate the output — it truncates the model's
   * working out and returns a worse answer that still parses. Generous by
   * default; a provider that charges by output token can turn it down.
   */
  maxOutputTokens: z.number().int().positive().default(32_000),
  temperature: z.number().min(0).max(2).default(0.2),
  maxRetries: z.number().int().min(0).default(2),
});
export type LlmConfig = z.infer<typeof LlmConfig>;

export const CrawlPolicy = z.object({
  maxDepth: z.number().int().min(0).default(3),
  maxPages: z.number().int().positive().default(100),
  /** Only follow links on the same origin as the seed URL. */
  sameOriginOnly: z.boolean().default(true),
  respectRobotsTxt: z.boolean().default(true),
  /** Requests per second across the whole crawl. */
  requestsPerSecond: z.number().positive().default(1),
  /** Per-page load timeout, ms. */
  navigationTimeoutMs: z.number().int().positive().default(30_000),
  /** Discover SPA routes by hooking History.pushState/replaceState. */
  discoverSpaRoutes: z.boolean().default(true),
  /**
   * Operate safe controls and record what happens.
   *
   * OFF by default: this is the first thing the crawler does that *acts* on a
   * site rather than observing one. Submit buttons, destructive-sounding
   * controls and excluded paths are never touched, but the honest default for
   * a stranger's site is still no.
   */
  observeInteractions: z.boolean().default(false),
  /** Controls operated per page when the sweep is on. */
  maxInteractionsPerPage: z.number().int().min(0).default(12),
  /** Glob-ish path fragments to never visit. */
  excludePatterns: z.array(z.string()).default(['/logout', '/signout', '/delete']),
  userAgent: z.string().default('SmartTestSuite/0.1 (+automated testing)'),
});
export type CrawlPolicy = z.infer<typeof CrawlPolicy>;

/**
 * MFA is deliberately unsupported. If a site requires it, use `storageState`:
 * log in once in a headed browser and hand the tool the saved session.
 */
export const AuthConfig = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({
    mode: z.literal('storageState'),
    /** Path relative to the project directory. */
    path: z.string().default('storageState.json'),
  }),
  z.object({
    mode: z.literal('scripted'),
    loginUrl: z.string().url(),
    usernameSelector: z.string(),
    passwordSelector: z.string(),
    submitSelector: z.string(),
    /** Read from env at run time; never persisted to the database. */
    usernameEnv: z.string().default('TARGET_USERNAME'),
    passwordEnv: z.string().default('TARGET_PASSWORD'),
    /** A locator that only appears once login succeeded. */
    successSelector: z.string(),
  }),
]);
export type AuthConfig = z.infer<typeof AuthConfig>;

export const ProjectConfig = z.object({
  id: z.string(),
  name: z.string().min(1),
  targetUrl: z.string().url(),
  crawl: CrawlPolicy.default({}),
  auth: AuthConfig.default({ mode: 'none' }),
  /** Generated tests may submit forms and issue mutating requests. */
  allowWrites: z.boolean().default(false),
  /** Attempt LLM selector repair when a locator fails at run time. */
  healEnabled: z.boolean().default(false),
  browsers: z.array(z.enum(['chromium', 'firefox', 'webkit'])).default(['chromium']),
  createdAt: z.string().datetime(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;
