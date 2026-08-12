import { z } from 'zod';

/** Output of prompt 01-analyze-site.md. */
export const SiteProfile = z.object({
  siteType: z.string(),
  domain: z.string(),
  summary: z.string(),
  primaryUserJourneys: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      /** Route patterns, in order, that the journey passes through. */
      pages: z.array(z.string()),
      importance: z.enum(['critical', 'high', 'medium', 'low']),
    }),
  ),
  criticalPages: z.array(z.object({ routePattern: z.string(), reason: z.string() })),
  riskAreas: z.array(z.string()),
  authModel: z.string(),
  detectedStack: z.array(z.string()).default([]),
});
export type SiteProfile = z.infer<typeof SiteProfile>;

export const TestCase = z.object({
  id: z.string(),
  title: z.string(),
  category: z.enum(['smoke', 'navigation', 'links', 'console', 'form-validation', 'form-submit', 'api']),
  priority: z.enum(['critical', 'high', 'medium', 'low']),
  /** Route pattern this test targets; must exist in the inventory. */
  targetPage: z.string(),
  /** Human-readable steps. The codegen prompt turns these into Playwright calls. */
  steps: z.array(z.string()),
  assertions: z.array(z.string()),
  /** Keys into the generated fixture file, e.g. "contactForm.valid[0]". */
  dataRefs: z.array(z.string()).default([]),
  /** Submits a form or issues a non-GET request; gated by allowWrites. */
  mutating: z.boolean(),
  rationale: z.string(),
});
export type TestCase = z.infer<typeof TestCase>;

/** Output of prompt 02-plan-testcases.md. */
export const TestPlan = z.object({
  projectId: z.string(),
  generatedAt: z.string().datetime(),
  model: z.string(),
  cases: z.array(TestCase),
  /** Things the LLM saw but deliberately did not plan for, with reasons. */
  outOfScope: z.array(z.object({ item: z.string(), reason: z.string() })).default([]),
});
export type TestPlan = z.infer<typeof TestPlan>;

export const DataRow = z.object({
  label: z.string(),
  values: z.record(z.string()),
  /** For invalid rows: which constraint this row is designed to violate. */
  violates: z.string().nullable().default(null),
  /** What the test should assert happens when this row is submitted. */
  expected: z.string(),
});
export type DataRow = z.infer<typeof DataRow>;

/** Output of prompt 03-generate-testdata.md. */
export const TestDataSet = z.object({
  projectId: z.string(),
  generatedAt: z.string().datetime(),
  forms: z.array(
    z.object({
      formId: z.string(),
      routePattern: z.string(),
      valid: z.array(DataRow),
      invalid: z.array(DataRow),
      edge: z.array(DataRow),
    }),
  ),
});
export type TestDataSet = z.infer<typeof TestDataSet>;

/** Output of prompt 06-heal-selector.md. */
export const HealSuggestion = z.object({
  replacement: z.string(),
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
});
export type HealSuggestion = z.infer<typeof HealSuggestion>;
