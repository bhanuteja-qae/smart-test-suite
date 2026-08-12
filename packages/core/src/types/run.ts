import { z } from 'zod';

export const StageName = z.enum(['crawl', 'profile', 'plan', 'data', 'generate', 'test']);
export type StageName = z.infer<typeof StageName>;

export const RunStatus = z.enum(['queued', 'running', 'passed', 'failed', 'cancelled', 'error']);
export type RunStatus = z.infer<typeof RunStatus>;

export const RunRecord = z.object({
  id: z.string(),
  projectId: z.string(),
  stage: StageName,
  status: RunStatus,
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  exitCode: z.number().int().nullable(),
  /** Free-form per-stage result summary shown in the dashboard. */
  summary: z.string().nullable(),
  reportPath: z.string().nullable(),
});
export type RunRecord = z.infer<typeof RunRecord>;

/** Streamed to the dashboard over SSE. */
export const LogEvent = z.object({
  runId: z.string(),
  ts: z.string().datetime(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  message: z.string(),
});
export type LogEvent = z.infer<typeof LogEvent>;
