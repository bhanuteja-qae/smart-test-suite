import { z } from 'zod';

/**
 * A hand edit the tool learned from.
 *
 * Every review a human performs is expensive judgment. Until now all of it was
 * discarded: fix a wrong assertion, regenerate, and the model made the identical
 * wrong guess. A correction records what was wrong, what replaced it, and — when
 * the human supplies one — why, so the mistake becomes unrepeatable.
 *
 * `pageHash` is what keeps this honest. A correction is evidence about a page as
 * it was. When that page changes, the correction becomes an unverified claim
 * rather than a fact, and must not be fed to a model as though it were still true.
 */
export const Correction = z.object({
  /** `<relativePath>#<blockId>` — the generated region this replaced. */
  id: z.string(),
  /** Route pattern the spec targets, for matching future generations. */
  route: z.string(),
  caseId: z.string(),
  /** The generated code the human rejected. */
  wrong: z.string(),
  /** What they replaced it with. */
  right: z.string(),
  /** Why, if stated. Empty when inferred from a silent edit. */
  reason: z.string().default(''),
  /** Hash of the inventory slice this correction depends on. */
  pageHash: z.string(),
  recordedAt: z.string().datetime(),
  /**
   * `active`   — the page still looks as it did; safe to feed to codegen.
   * `stale`    — the page changed; surface to the human, do not assert it.
   */
  status: z.enum(['active', 'stale']).default('active'),
});
export type Correction = z.infer<typeof Correction>;

export const CorrectionLog = z.object({
  projectId: z.string(),
  corrections: z.array(Correction).default([]),
  /**
   * `<relativePath>#<blockId>` -> the exact text this tool last generated.
   * Diffing against it is how a human edit is detected at all.
   */
  lastGenerated: z.record(z.string()).default({}),
});
export type CorrectionLog = z.infer<typeof CorrectionLog>;
