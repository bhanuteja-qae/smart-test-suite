import type { FastifyPluginAsync } from 'fastify';
import type { RunRecord } from '@sts/core/types';
import { getRun, isTerminalStatus, listLogs, type StoredLog } from '../db.js';
import { fail } from '../http.js';
import { getQueue } from '../queue.js';

const HEARTBEAT_MS = 15_000;
const BACKLOG_PAGE = 2_000;

function sseFrame(event: string, data: unknown, id?: number): string {
  const payload = JSON.stringify(data);
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${payload}\n\n`;
}

/**
 * `GET /api/runs/:runId/events` — Server-Sent Events.
 *
 * Order of operations matters: the live listener is attached *before* the
 * historical rows are read, and live lines are buffered until the backlog has
 * been written. Every log frame carries its database id, so the client can
 * reconnect with `Last-Event-ID` (or `?after=`) and lose nothing.
 */
export const eventRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { runId: string }; Querystring: { after?: string } }>(
    '/runs/:runId/events',
    async (request, reply) => {
      const { runId } = request.params;
      const run = getRun(runId);
      if (run === null) {
        return fail(reply, 404, 'run_not_found', `No run with id ${runId}.`);
      }

      const headerId = Number.parseInt(request.headers['last-event-id'] as string | undefined ?? '', 10);
      const queryId = Number.parseInt(request.query.after ?? '', 10);
      let cursor = 0;
      if (Number.isFinite(headerId) && headerId > 0) cursor = headerId;
      else if (Number.isFinite(queryId) && queryId > 0) cursor = queryId;

      const queue = getQueue();
      const res = reply.raw;
      reply.hijack();

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        // Defeat proxy buffering (nginx and friends).
        'x-accel-buffering': 'no',
      });
      res.socket?.setNoDelay(true);

      let closed = false;
      const write = (chunk: string): void => {
        if (closed || res.writableEnded) return;
        try {
          res.write(chunk);
        } catch {
          closed = true;
        }
      };

      // --- live subscription (attached first, buffered until backlog is out)
      const logTopic = `log:${runId}`;
      const statusTopic = `status:${runId}`;
      let backlogSent = false;
      let buffered: StoredLog[] = [];
      let lastSentId = cursor;

      const emitLog = (entry: StoredLog): void => {
        if (entry.id <= lastSentId) return;
        lastSentId = entry.id;
        write(sseFrame('log', entry, entry.id));
      };

      const onLog = (entry: StoredLog): void => {
        if (!backlogSent) {
          buffered.push(entry);
          return;
        }
        emitLog(entry);
      };

      let finished = false;
      const onStatus = (record: RunRecord): void => {
        if (finished) return;
        finished = true;
        // Drain anything that landed in the same tick as the exit.
        if (!backlogSent) {
          backlogSent = true;
          for (const entry of buffered) emitLog(entry);
          buffered = [];
        }
        write(sseFrame('status', record));
        cleanup();
        if (!res.writableEnded) res.end();
      };

      const heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS);
      heartbeat.unref?.();

      const cleanup = (): void => {
        closed = true;
        clearInterval(heartbeat);
        queue.events.off(logTopic, onLog);
        queue.events.off(statusTopic, onStatus);
      };

      queue.events.on(logTopic, onLog);
      queue.events.on(statusTopic, onStatus);
      request.raw.on('close', () => {
        cleanup();
      });
      request.raw.on('error', () => {
        cleanup();
      });

      // A comment, not a named event: EventSource already fires its own `open`
      // and a second frame of that name would double-fire client handlers.
      write(`retry: 3000\n: connected to ${runId} (status ${run.status}, since ${cursor})\n\n`);

      // --- historical backlog, paged so a huge run never builds one giant string
      for (;;) {
        const page = listLogs(runId, { afterId: lastSentId, limit: BACKLOG_PAGE });
        for (const entry of page) emitLog(entry);
        if (page.length < BACKLOG_PAGE || closed) break;
        // Yield between pages so a 100k-line backlog cannot stall the loop.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      backlogSent = true;
      for (const entry of buffered) emitLog(entry);
      buffered = [];

      // The run may have finished while we were reading the backlog; the queue
      // would have emitted its status before we started listening.
      const current = getRun(runId);
      if (current !== null && isTerminalStatus(current.status) && !queue.isActive(runId)) {
        onStatus(current);
      }

      return reply;
    },
  );
};

export default eventRoutes;
