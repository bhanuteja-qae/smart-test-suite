import { z } from 'zod';

/**
 * What a model saw in a screenshot.
 *
 * This file exists to make one boundary impossible to cross by accident: nothing
 * here ever becomes a passing or failing assertion.
 *
 * The reason is the tiering in `docs/finding-bugs.md`. "Is this button covered"
 * is a *measurement* — `document.elementFromPoint` answers it, and the health
 * battery asserts on it. "Does this page look unbalanced", "is that heading too
 * close to the ad", "does this feel cluttered" are *judgements about intent*, and
 * an automated verdict on a judgement is a guess. This project's entire history
 * of false positives is guesses that were allowed to fail a build.
 *
 * So a visual review is a report a person reads. It is genuinely useful — a
 * human skimming forty screenshots misses things, and a model does not get
 * bored — but it is evidence for a conversation, not a gate.
 */

/**
 * How much of this observation is measurement and how much is opinion.
 *
 * `measured` observations must quote a fact the crawler supplied. They are the
 * ones worth acting on immediately, and the ones where a model is least likely
 * to be inventing.
 */
export const VisualEvidence = z.enum([
  /** Corroborated by a measurement the crawl already made. */
  'measured',
  /** Plainly visible in the image — text overlapping text, a blank region. */
  'observed',
  /** An opinion about quality, balance or intent. */
  'judgement',
]);
export type VisualEvidence = z.infer<typeof VisualEvidence>;

export const VisualObservation = z.object({
  /** Short, specific: "bottom banner covers four sidebar links". */
  summary: z.string(),
  /**
   * Where on the page, in words a person can find without coordinates —
   * "left sidebar, below 'Buttons'". Models are unreliable at pixel positions
   * and reliable at spatial description, so the schema asks for the latter.
   */
  where: z.string(),
  evidence: VisualEvidence,
  /**
   * For `measured`: the crawl fact this rests on, quoted. For anything else,
   * what in the image supports it. An observation that cannot fill this in is
   * one nobody can check.
   */
  basis: z.string(),
  /** How much this would matter to a user who hit it. */
  impact: z.enum(['blocks-use', 'degrades-use', 'cosmetic']),
  /** Which of the documented layout expectations it relates to, if any. */
  guideline: z.string().nullable().default(null),
});
export type VisualObservation = z.infer<typeof VisualObservation>;

export const VisualPageReview = z.object({
  routePattern: z.string(),
  screenshotPath: z.string(),
  /** One or two sentences: what this page is and how it presents. */
  impression: z.string(),
  observations: z.array(VisualObservation).default([]),
  /**
   * Whether advertising or third-party embeds are placed acceptably here,
   * judged against `docs/ad-placement.md`. Null when the page carries none.
   */
  adPlacement: z
    .object({
      verdict: z.enum(['acceptable', 'intrusive', 'covers-content']),
      reasoning: z.string(),
    })
    .nullable()
    .default(null),
});
export type VisualPageReview = z.infer<typeof VisualPageReview>;

/** Output of prompt `07-visual-review.md`. Advisory in its entirety. */
export const VisualReport = z.object({
  projectId: z.string(),
  generatedAt: z.string().datetime(),
  model: z.string(),
  /** Viewport the screenshots were taken at — every judgement is relative to it. */
  viewport: z.object({ width: z.number().int(), height: z.number().int() }),
  pages: z.array(VisualPageReview).default([]),
  /** Patterns that recur across pages — usually the ones worth fixing first. */
  siteWidePatterns: z.array(z.string()).default([]),
  /**
   * Standing reminder, carried in the artifact itself so it survives being read
   * out of context by a dashboard, a report or another tool.
   */
  advisory: z
    .literal(
      'Advisory only. Nothing in this report is a test result and none of it fails a build. ' +
        'Mechanically verifiable layout defects are asserted by the health battery instead.',
    )
    .default(
      'Advisory only. Nothing in this report is a test result and none of it fails a build. ' +
        'Mechanically verifiable layout defects are asserted by the health battery instead.',
    ),
});
export type VisualReport = z.infer<typeof VisualReport>;
