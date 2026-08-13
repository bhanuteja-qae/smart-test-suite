/**
 * Structural mirror of the locked contracts in @sts/core/src/types.
 *
 * The web bundle is not allowed to depend on @sts/core (it would drag zod and a
 * build step into the browser bundle), so these are hand-kept plain types with
 * identical shapes. If a contract in packages/core/src/types changes, change it
 * here too — nothing enforces that automatically.
 */

/* ---------------------------------------------------------------- config.ts */

export interface CrawlPolicy {
  maxDepth: number;
  maxPages: number;
  sameOriginOnly: boolean;
  respectRobotsTxt: boolean;
  requestsPerSecond: number;
  navigationTimeoutMs: number;
  discoverSpaRoutes: boolean;
  excludePatterns: string[];
  userAgent: string;
}

export type AuthMode = 'none' | 'storageState' | 'scripted';

export interface AuthNone {
  mode: 'none';
}

export interface AuthStorageState {
  mode: 'storageState';
  path: string;
}

export interface AuthScripted {
  mode: 'scripted';
  loginUrl: string;
  usernameSelector: string;
  passwordSelector: string;
  submitSelector: string;
  usernameEnv: string;
  passwordEnv: string;
  successSelector: string;
}

export type AuthConfig = AuthNone | AuthStorageState | AuthScripted;

export type BrowserName = 'chromium' | 'firefox' | 'webkit';

export interface ProjectConfig {
  id: string;
  name: string;
  targetUrl: string;
  crawl: CrawlPolicy;
  auth: AuthConfig;
  allowWrites: boolean;
  healEnabled: boolean;
  browsers: BrowserName[];
  createdAt: string;
}

/* ------------------------------------------------------------------- run.ts */

export const STAGE_NAMES = ['crawl', 'profile', 'plan', 'data', 'generate', 'test'] as const;
export type StageName = (typeof STAGE_NAMES)[number];

export const RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'cancelled', 'error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunRecord {
  id: string;
  projectId: string;
  stage: StageName;
  status: RunStatus;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  summary: string | null;
  reportPath: string | null;
}

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogEvent {
  runId: string;
  ts: string;
  level: LogLevel;
  message: string;
}

/* ------------------------------------------------------------------ site.ts */

export interface SelectorCandidate {
  strategy: 'role' | 'label' | 'testId' | 'placeholder' | 'text' | 'css';
  expression: string;
  priority: number;
  matchCount: number;
}

export interface FieldModel {
  name: string;
  label: string | null;
  type: string;
  required: boolean;
  placeholder: string | null;
  constraints: Record<string, string>;
  options: Array<{ value: string; label: string }>;
  selectors: SelectorCandidate[];
}

export interface FormModel {
  id: string;
  name: string | null;
  action: string | null;
  method: string;
  fields: FieldModel[];
  submit: SelectorCandidate | null;
  mutating: boolean;
}

export interface PageNode {
  url: string;
  routePattern: string;
  title: string;
  statusCode: number;
  depth: number;
  discoveredVia: 'seed' | 'link' | 'spaRoute' | 'sitemap';
  headings: Array<{ level: number; text: string }>;
  landmarks: string[];
  forms: FormModel[];
  interactive: SelectorCandidate[];
  outboundLinks: string[];
  consoleErrors: string[];
  failedRequests: Array<{ url: string; status: number }>;
  webVitals: { lcpMs: number | null; clsScore: number | null; ttfbMs: number | null } | null;
  screenshotPath: string | null;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface ApiEndpoint {
  method: HttpMethod;
  urlPattern: string;
  sampleUrl: string;
  source: 'networkCapture' | 'openapi';
  requestContentType: string | null;
  /** Shape-only sample; contract types it as unknown. */
  requestShape: unknown;
  responseStatus: number | null;
  responseShape: unknown;
  requiresAuth: boolean;
  mutating: boolean;
}

export interface SiteInventory {
  projectId: string;
  seedUrl: string;
  crawledAt: string;
  pages: PageNode[];
  endpoints: ApiEndpoint[];
  techSignals: string[];
  robotsTxtFound: boolean;
  sitemapUrls: string[];
  openApiSpecUrl: string | null;
  stats: { pagesVisited: number; pagesSkipped: number; durationMs: number };
}

/* ------------------------------------------------------------------ plan.ts */

export type Importance = 'critical' | 'high' | 'medium' | 'low';

export interface SiteProfile {
  siteType: string;
  domain: string;
  summary: string;
  primaryUserJourneys: Array<{
    name: string;
    description: string;
    pages: string[];
    importance: Importance;
  }>;
  criticalPages: Array<{ routePattern: string; reason: string }>;
  riskAreas: string[];
  authModel: string;
  detectedStack: string[];
}

export const TEST_CATEGORIES = [
  'smoke',
  'navigation',
  'links',
  'console',
  'form-validation',
  'form-submit',
  'api',
] as const;
export type TestCategory = (typeof TEST_CATEGORIES)[number];

/** Mirrors `core/types/plan.ts`. See there for what each tier means. */
export const ORACLE_TIERS = ['implicit', 'derived', 'declared', 'judgement'] as const;
export type OracleTier = (typeof ORACLE_TIERS)[number];

export interface TestCase {
  id: string;
  title: string;
  category: TestCategory;
  priority: Importance;
  targetPage: string;
  /** The observable that would prove this test failed. */
  oracle: string;
  /** Where that knowledge comes from. `judgement` never reaches a plan. */
  oracleTier: OracleTier;
  steps: string[];
  assertions: string[];
  dataRefs: string[];
  mutating: boolean;
  rationale: string;
}

export interface TestPlan {
  projectId: string;
  generatedAt: string;
  model: string;
  cases: TestCase[];
  outOfScope: Array<{ item: string; reason: string }>;
}

export interface DataRow {
  label: string;
  values: Record<string, string>;
  violates: string | null;
  expected: string;
}

export interface TestDataSet {
  projectId: string;
  generatedAt: string;
  forms: Array<{
    formId: string;
    routePattern: string;
    valid: DataRow[];
    invalid: DataRow[];
    edge: DataRow[];
  }>;
}

/* --------------------------------------------------------- API-only shapes */

/**
 * GET /api/projects. The list endpoint is expected to decorate each project
 * with its most recent run so the table can show a status without N extra
 * requests; the field is optional so the UI degrades to "—" if the server
 * omits it.
 */
export interface ProjectSummary extends ProjectConfig {
  lastRun?: RunRecord | null;
}

/** POST /api/projects body. Server applies contract defaults for the rest. */
export interface NewProjectInput {
  name: string;
  targetUrl: string;
  crawl: Pick<CrawlPolicy, 'maxDepth' | 'maxPages'>;
  auth: AuthConfig;
  allowWrites: boolean;
  healEnabled: boolean;
  browsers: BrowserName[];
}

/** PATCH /api/projects/:id body. */
export type ProjectPatch = Partial<Omit<ProjectConfig, 'id' | 'createdAt'>>;

/** One generated spec file from GET /api/projects/:id/specs. */
export interface SpecFile {
  /** Path relative to the project's tests/ directory. */
  path: string;
  content: string;
  bytes: number | null;
  updatedAt: string | null;
}
