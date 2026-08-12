import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { StageName } from '@sts/core/types';
import type { RunRecord } from '@sts/core/types';
import { getRun, insertRun, isTerminalStatus, listLogs, listRunsByProject, updateRun } from '../db.js';
import { fail, formatZodError, takeProject, takeProjectId } from '../http.js';
import { dataDir, ensureProjectDirs, reportDir } from '../paths.js';
import { getQueue } from '../queue.js';

const CreateRunBody = z.object({ stage: StageName });

const ListLogsQuery = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(50_000).optional(),
});

/** Entrypoint of the CLI the server shells out to. Overridable for dev. */
export function cliEntry(): string {
  const configured = process.env.CLI_ENTRY?.trim();
  return configured && configured.length > 0
    ? configured
    : '/app/packages/cli/dist/index.js';
}

export function buildRunCommand(stage: StageName, projectId: string): { command: string; args: string[] } {
  return {
    command: process.execPath, // the node binary currently running the server
    args: [cliEntry(), stage, '--project', projectId],
  };
}

export const runRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Params: { id: string } }>('/projects/:id/runs', async (request, reply) => {
    const project = takeProject(reply, request.params.id);
    if (project === null) return reply;

    const parsed = CreateRunBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(
        reply,
        400,
        'invalid_body',
        `Body must be { stage: ${StageName.options.join(' | ')} }.`,
        formatZodError(parsed.error),
      );
    }
    const { stage } = parsed.data;
    const queue = getQueue();

    // Two stages writing the same project directory would corrupt artifacts.
    if (queue.hasActiveForProject(project.id)) {
      return fail(
        reply,
        409,
        'run_in_progress',
        `Project ${project.id} already has a run in flight. Cancel it or wait for it to finish.`,
      );
    }

    ensureProjectDirs(project.id);
    const record = insertRun({ id: randomUUID(), projectId: project.id, stage });
    const { command, args } = buildRunCommand(stage, project.id);

    try {
      queue.enqueue({
        runId: record.id,
        projectId: project.id,
        stage,
        command,
        args,
        env: {
          ...process.env,
          DATA_DIR: dataDir(),
          STS_PROJECT_ID: project.id,
          STS_RUN_ID: record.id,
          FORCE_COLOR: '0',
        },
        reportPath: stage === 'test' ? reportDir(project.id) : undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = updateRun(record.id, {
        status: 'error',
        finishedAt: new Date().toISOString(),
        summary: message,
      });
      return fail(reply, 503, 'queue_unavailable', message, failed);
    }

    const enqueued: RunRecord = getRun(record.id) ?? record;
    return reply.status(201).header('location', `/api/runs/${record.id}`).send(enqueued);
  });

  app.get<{ Params: { id: string } }>('/projects/:id/runs', async (request, reply) => {
    const id = takeProjectId(reply, request.params.id);
    if (id === null) return reply;
    return listRunsByProject(id);
  });

  app.get<{ Params: { runId: string } }>('/runs/:runId', async (request, reply) => {
    const run = getRun(request.params.runId);
    if (run === null) {
      return fail(reply, 404, 'run_not_found', `No run with id ${request.params.runId}.`);
    }
    return run;
  });

  app.post<{ Params: { runId: string } }>('/runs/:runId/cancel', async (request, reply) => {
    const run = getRun(request.params.runId);
    if (run === null) {
      return fail(reply, 404, 'run_not_found', `No run with id ${request.params.runId}.`);
    }
    if (isTerminalStatus(run.status)) {
      return fail(reply, 409, 'run_not_cancellable', `Run ${run.id} already finished (${run.status}).`);
    }

    const accepted = getQueue().cancel(run.id);
    if (!accepted) {
      // Row says queued/running but this process owns no such job — it is a
      // leftover from a previous boot. Reconcile it.
      const reconciled = updateRun(run.id, {
        status: 'error',
        finishedAt: new Date().toISOString(),
        summary: 'Run is not owned by this server process; marked as errored.',
      });
      return reply.status(200).send(reconciled ?? run);
    }

    return getRun(run.id) ?? run;
  });

  app.get<{ Params: { runId: string }; Querystring: Record<string, string> }>(
    '/runs/:runId/logs',
    async (request, reply) => {
      const run = getRun(request.params.runId);
      if (run === null) {
        return fail(reply, 404, 'run_not_found', `No run with id ${request.params.runId}.`);
      }
      const query = ListLogsQuery.safeParse(request.query ?? {});
      if (!query.success) {
        return fail(reply, 400, 'invalid_query', 'Invalid query parameters.', formatZodError(query.error));
      }
      const options: { afterId?: number; limit?: number } = {};
      if (query.data.after !== undefined) options.afterId = query.data.after;
      if (query.data.limit !== undefined) options.limit = query.data.limit;
      return listLogs(run.id, options);
    },
  );
};

export default runRoutes;
