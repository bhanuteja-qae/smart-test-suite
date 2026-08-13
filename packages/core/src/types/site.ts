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
  /**
   * The `frameLocator(...)` selector this candidate lives behind, if any.
   *
   * Elements inside an iframe are not reachable from `page` — they need frame
   * scoping first. This is the one place a raw selector string is unavoidable,
   * since `frameLocator` takes one by definition.
   */
  frame: z.string().nullable().default(null),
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

/**
 * A heading plus the prose beneath it.
 *
 * Sites document themselves. A crawl that keeps only headings throws away the
 * text that says what a section is *for* — on one target, every section
 * described the exact automation hazard it posed, and the planner never saw a
 * word of it. Intent is usually sitting in the DOM for free.
 */
export const PageSection = z.object({
  heading: z.string(),
  level: z.number().int().min(1).max(6),
  /** Prose under this heading, whitespace-collapsed and truncated. */
  text: z.string(),
  /** Accessible names of interactive controls inside this section. */
  controls: z.array(z.string()).default([]),
});
export type PageSection = z.infer<typeof PageSection>;

/**
 * State the DOM does not show you.
 *
 * "Assert localStorage directly — the UI can lie" is the whole point: a page can
 * render a logged-in header while the session is gone, or show a pressed button
 * whose `aria-pressed` never updated. None of that is visible to a selector.
 *
 * Values are never stored — only key names, types and lengths — matching the
 * shape-only discipline already applied to API bodies.
 */
export const StorageKey = z.object({
  key: z.string(),
  /** `typeof` the stored value once parsed: string, number, object, array. */
  type: z.string(),
  length: z.number().int().min(0),
});

export const PageState = z.object({
  localStorageKeys: z.array(StorageKey).default([]),
  sessionStorageKeys: z.array(StorageKey).default([]),
  /** Names and flags only; cookie values are never recorded. */
  cookies: z
    .array(
      z.object({
        name: z.string(),
        httpOnly: z.boolean(),
        secure: z.boolean(),
        sameSite: z.string(),
      }),
    )
    .default([]),
  /** Playwright's structured accessibility tree as YAML — roles, names, states. */
  ariaSnapshot: z.string().nullable().default(null),
});
export type PageState = z.infer<typeof PageState>;

/**
 * What actually happened when a control was operated.
 *
 * Every wrong assertion the tool has produced concerned behaviour it never
 * observed: a form that navigates to an error page instead of staying put, a
 * URL that never gained the expected query string, a dialog nobody knew fired.
 * The planner was asked to predict post-interaction state from static markup,
 * and it guessed plausibly and wrongly.
 *
 * This records the answer instead of inviting a guess.
 */
export const InteractionOutcome = z.object({
  /** The candidate expression that was operated. */
  control: z.string(),
  trigger: z.enum(['click', 'check']),
  /** URL after the interaction settled; unchanged means it stayed put. */
  urlAfter: z.string().nullable().default(null),
  urlChanged: z.boolean().default(false),
  /** Accessible names that were not on the page before. */
  appeared: z.array(z.string()).default([]),
  disappeared: z.array(z.string()).default([]),
  /** A native dialog fired — the hazard that previously deadlocked a whole run. */
  dialog: z.object({ type: z.string(), message: z.string() }).nullable().default(null),
  /** Requests this control triggered that plain navigation never did. */
  requests: z.array(z.string()).default([]),
  consoleErrors: z.array(z.string()).default([]),
  /** How long the resulting change took to settle — informs waiting strategy. */
  settleMs: z.number().int().nullable().default(null),
  /** Set when the control was deliberately not operated. */
  skippedReason: z.string().nullable().default(null),
});
export type InteractionOutcome = z.infer<typeof InteractionOutcome>;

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
  /** Headings with the prose beneath them — what the page says it does. */
  sections: z.array(PageSection).default([]),
  /** Storage, cookies and the accessibility tree, captured after load. */
  state: PageState.nullable().default(null),
  /** What happened when controls were operated. Empty unless the sweep ran. */
  interactions: z.array(InteractionOutcome).default([]),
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

/**
 * A login or registration form the crawl found.
 *
 * Most of an application lives behind a login, so a tool that can only test the
 * logged-out shell tests almost nothing. The planner used to route "needs
 * credentials" straight to `outOfScope`; when the site offers registration, that
 * precondition is *satisfiable* rather than blocking — create an account, then
 * use it.
 *
 * Classification is deterministic — a password field plus the wording of the
 * form's own submit control — because a guess here creates real accounts on
 * someone else's system.
 */
export const AuthFlow = z.object({
  kind: z.enum(['login', 'registration']),
  /** Route the form lives on. */
  routePattern: z.string(),
  url: z.string(),
  formId: z.string(),
  /** Field names by role, so the setup script knows what to fill. */
  fields: z.object({
    username: z.string().nullable().default(null),
    email: z.string().nullable().default(null),
    password: z.string().nullable().default(null),
    confirmPassword: z.string().nullable().default(null),
  }),
  /** Selector expression for the control that submits it. */
  submit: z.string().nullable().default(null),
  /** Why it was classified this way — kept so a wrong call is auditable. */
  evidence: z.string(),
});
export type AuthFlow = z.infer<typeof AuthFlow>;

/**
 * An edge in the site's navigation graph.
 *
 * `observed: true` means the crawler clicked the control and watched it happen.
 * `observed: false` means the edge was inferred from an anchor's href and never
 * walked. The distinction is the whole value: a planner that treats both alike
 * is guessing again, just with more structure.
 */
export const Transition = z.object({
  from: z.string(),
  to: z.string(),
  /** Candidate expression that causes the move. */
  viaControl: z.string(),
  observed: z.boolean(),
});
export type Transition = z.infer<typeof Transition>;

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
  /** Navigation edges — walked during the sweep, or inferred from links. */
  transitions: z.array(Transition).default([]),
  /** Login and registration forms, for satisfying auth preconditions. */
  authFlows: z.array(AuthFlow).default([]),
  stats: z.object({
    pagesVisited: z.number().int(),
    pagesSkipped: z.number().int(),
    durationMs: z.number().int(),
  }),
});
export type SiteInventory = z.infer<typeof SiteInventory>;
