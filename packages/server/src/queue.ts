import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import type { RunRecord, StageName } from '@sts/core/types';
import {
  appendLogs,
  getRun,
  isTerminalStatus,
  updateRun,
  type LogLevel,
  type NewLog,
  type StoredLog,
} from './db.js';

export interface EnqueueOptions {
  runId: string;
  projectId: string;
  stage: StageName;
  /** Executable to spawn, e.g. `process.execPath`. */
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * If set and the directory/file exists once the job exits, it is written to
   * `runs.report_path`.
   */
  reportPath?: string;
}

export interface QueueStats {
  running: number;
  queued: number;
  concurrency: number;
  draining: boolean;
}

/** Emitted on `status:<runId>` when a run reaches a terminal state. */
export type StatusEvent = RunRecord;

const MAX_LINE_LENGTH = 8_000;
const FLUSH_INTERVAL_MS = 40;
const FLUSH_THRESHOLD = 200;
const SIGKILL_GRACE_MS = 5_000;
const SUMMARY_MAX = 500;

function nowIso(): string {
  return new Date().toISOString();
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}… [truncated]`;
}

interface PendingJob {
  options: EnqueueOptions;
}

interface ActiveJob {
  options: EnqueueOptions;
  child: ChildProcess;
  cancelRequested: boolean;
  killTimer: NodeJS.Timeout | null;
  lastLine: string | null;
  exited: Promise<void>;
}

/**
 * In-process job runner. One child process per run, bounded concurrency,
 * line-oriented log capture into sqlite + an EventEmitter for SSE fan-out.
 *
 * Nothing here blocks the event loop: child output is consumed as it streams,
 * and database writes are batched onto a short timer rather than performed
 * once per line.
 */
export class RunQueue {
  readonly events = new EventEmitter();

  #concurrency: number;
  #pending: PendingJob[] = [];
  #active = new Map<string, ActiveJob>();
  #draining = false;
  #logBuffer: NewLog[] = [];
  #flushTimer: NodeJS.Timeout | null = null;

  constructor(concurrency = 2) {
    this.#concurrency = Math.max(1, Math.floor(concurrency));
    // SSE fan-out can legitimately attach many listeners per run.
    this.events.setMaxListeners(0);
    // An EventEmitter with no 'error' listener throws on emit; keep a default.
    this.events.on('error', (error: unknown) => {
      console.error('[queue]', error);
    });
  }

  get concurrency(): number {
    return this.#concurrency;
  }

  stats(): QueueStats {
    return {
      running: this.#active.size,
      queued: this.#pending.length,
      concurrency: this.#concurrency,
      draining: this.#draining,
    };
  }

  isActive(runId: string): boolean {
    return this.#active.has(runId) || this.#pending.some((job) => job.options.runId === runId);
  }

  hasActiveForProject(projectId: string): boolean {
    for (const job of this.#active.values()) {
      if (job.options.projectId === projectId) return true;
    }
    return this.#pending.some((job) => job.options.projectId === projectId);
  }

  /** Queues a run. The run row must already exist with status `queued`. */
  enqueue(options: EnqueueOptions): void {
    if (this.#draining) {
      throw new Error('Queue is shutting down; not accepting new runs.');
    }
    this.#pending.push({ options });
    this.#pump();
  }

  /**
   * Cancels a queued or running job. Returns false when the run is unknown to
   * this queue (already finished, or never started here).
   */
  cancel(runId: string): boolean {
    const pendingIndex = this.#pending.findIndex((job) => job.options.runId === runId);
    if (pendingIndex >= 0) {
      this.#pending.splice(pendingIndex, 1);
      this.#log(runId, 'warn', 'Run cancelled before it started.');
      this.#finish(runId, 'cancelled', null, 'Cancelled before starting.');
      return true;
    }

    const active = this.#active.get(runId);
    if (active === undefined) return false;
    if (active.cancelRequested) return true;

    active.cancelRequested = true;
    this.#log(runId, 'warn', 'Cancellation requested: sending SIGTERM.');
    active.child.kill('SIGTERM');
    active.killTimer = setTimeout(() => {
      if (this.#active.has(runId) && active.child.exitCode === null) {
        this.#log(runId, 'warn', `Still alive after ${SIGKILL_GRACE_MS}ms: sending SIGKILL.`);
        active.child.kill('SIGKILL');
      }
    }, SIGKILL_GRACE_MS);
    active.killTimer.unref?.();
    return true;
  }

  /**
   * Stops accepting work, cancels anything still queued, and waits for running
   * children up to `graceMs` before terminating them.
   */
  async shutdown(graceMs = 10_000): Promise<void> {
    this.#draining = true;

    const stillPending = this.#pending.splice(0, this.#pending.length);
    for (const job of stillPending) {
      this.#log(job.options.runId, 'warn', 'Server shutting down: run cancelled while queued.');
      this.#finish(job.options.runId, 'cancelled', null, 'Cancelled: server shutting down.');
    }

    const waitAll = Promise.all([...this.#active.values()].map((job) => job.exited));
    const timedOut = await Promise.race([
      waitAll.then(() => false),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), graceMs);
        timer.unref?.();
      }),
    ]);

    if (timedOut) {
      for (const runId of [...this.#active.keys()]) {
        this.cancel(runId);
      }
      await Promise.race([
        Promise.all([...this.#active.values()].map((job) => job.exited)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SIGKILL_GRACE_MS + 1_000);
          timer.unref?.();
        }),
      ]);
    }

    this.#flushLogs();
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
  }

  // --- internals ----------------------------------------------------------

  #pump(): void {
    while (!this.#draining && this.#active.size < this.#concurrency && this.#pending.length > 0) {
      const next = this.#pending.shift();
      if (next === undefined) break;
      this.#start(next.options);
    }
  }

  #start(options: EnqueueOptions): void {
    const { runId } = options;
    updateRun(runId, { status: 'running', startedAt: nowIso() });

    let child: ChildProcess;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(runId, 'error', `Failed to spawn: ${message}`);
      this.#finish(runId, 'error', null, `Failed to spawn: ${message}`);
      queueMicrotask(() => this.#pump());
      return;
    }

    let resolveExited: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const job: ActiveJob = {
      options,
      child,
      cancelRequested: false,
      killTimer: null,
      lastLine: null,
      exited,
    };
    this.#active.set(runId, job);

    this.#log(
      runId,
      'info',
      `$ ${options.command} ${options.args.join(' ')}${options.cwd === undefined ? '' : `  (cwd: ${options.cwd})`}`,
    );

    if (child.stdout !== null) this.#attachStream(job, child.stdout, 'info');
    if (child.stderr !== null) this.#attachStream(job, child.stderr, 'error');

    let settled = false;
    const settle = (status: 'passed' | 'failed' | 'cancelled' | 'error', code: number | null, summary: string) => {
      if (settled) return;
      settled = true;
      if (job.killTimer !== null) {
        clearTimeout(job.killTimer);
        job.killTimer = null;
      }
      this.#active.delete(runId);
      this.#finish(runId, status, code, summary, options.reportPath);
      resolveExited();
      queueMicrotask(() => this.#pump());
    };

    child.on('error', (error: Error) => {
      this.#log(runId, 'error', `Process error: ${error.message}`);
      settle('error', null, `Process error: ${error.message}`);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const tail = job.lastLine === null ? null : truncate(job.lastLine, SUMMARY_MAX);
      if (job.cancelRequested) {
        this.#log(runId, 'warn', `Cancelled (signal ${signal ?? 'none'}).`);
        settle('cancelled', code, 'Cancelled by user.');
        return;
      }
      if (code === 0) {
        this.#log(runId, 'info', 'Process exited with code 0.');
        settle('passed', 0, tail ?? `${options.stage} completed.`);
        return;
      }
      const detail = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`;
      this.#log(runId, 'error', `Process exited with ${detail}.`);
      settle('failed', code, tail ?? `${options.stage} failed (${detail}).`);
    });
  }

  #attachStream(job: ActiveJob, stream: NodeJS.ReadableStream, level: LogLevel): void {
    let remainder = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const parts = (remainder + chunk).split(/\r?\n/);
      remainder = parts.pop() ?? '';
      if (remainder.length > MAX_LINE_LENGTH) {
        // A single pathological line (no newline in sight): flush what we have.
        parts.push(remainder);
        remainder = '';
      }
      for (const part of parts) {
        const line = part.replace(/\r$/, '');
        if (line.trim().length === 0) continue;
        // The CLI emits `[level] message`. Lift that level onto the record and
        // drop the prefix, so the dashboard colour-codes debug/warn correctly
        // instead of showing every stdout line as info and double-prefixing it.
        const tagged = /^\[(debug|info|warn|error)\]\s(.*)$/s.exec(line);
        const text = truncate(tagged?.[2] ?? line, MAX_LINE_LENGTH);
        const lineLevel = (tagged?.[1] as LogLevel | undefined) ?? level;
        job.lastLine = text;
        this.#log(job.options.runId, lineLevel, text);
      }
    });
    stream.on('error', (error: Error) => {
      this.#log(job.options.runId, 'warn', `Stream error: ${error.message}`);
    });
  }

  #log(runId: string, level: LogLevel, message: string): void {
    this.#logBuffer.push({ runId, ts: nowIso(), level, message });
    if (this.#logBuffer.length >= FLUSH_THRESHOLD) {
      this.#flushLogs();
      return;
    }
    if (this.#flushTimer === null) {
      this.#flushTimer = setTimeout(() => this.#flushLogs(), FLUSH_INTERVAL_MS);
      this.#flushTimer.unref?.();
    }
  }

  /** Persists buffered lines and fans them out to SSE listeners with their ids. */
  #flushLogs(): void {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#logBuffer.length === 0) return;
    const batch = this.#logBuffer;
    this.#logBuffer = [];
    let stored: StoredLog[];
    try {
      stored = appendLogs(batch);
    } catch (error) {
      // A single bad row (e.g. its run was deleted mid-flight) aborts the whole
      // transaction. Retry row by row so other runs keep their output, and
      // never let a logging failure take the server down.
      const message = error instanceof Error ? error.message : String(error);
      this.events.emit('error', new Error(`Batched log insert failed (${message}); retrying rows`));
      stored = [];
      for (const entry of batch) {
        try {
          stored.push(...appendLogs([entry]));
        } catch {
          /* row dropped on purpose */
        }
      }
    }
    for (const entry of stored) {
      this.events.emit(`log:${entry.runId}`, entry);
    }
  }

  #finish(
    runId: string,
    status: 'passed' | 'failed' | 'cancelled' | 'error',
    exitCode: number | null,
    summary: string,
    reportPath?: string,
  ): void {
    this.#flushLogs();
    const existing = getRun(runId);
    if (existing !== null && isTerminalStatus(existing.status)) return;
    const record = updateRun(runId, {
      status,
      finishedAt: nowIso(),
      exitCode,
      summary: truncate(summary, SUMMARY_MAX),
      // A failed Playwright run still produces a report — keep it either way.
      reportPath:
        reportPath !== undefined &&
        (status === 'passed' || status === 'failed') &&
        existsSync(reportPath)
          ? reportPath
          : (existing?.reportPath ?? null),
    });
    if (record !== null) {
      this.events.emit(`status:${runId}`, record);
    }
  }
}

let singleton: RunQueue | null = null;

/** Process-wide queue, sized from `MAX_CONCURRENT_RUNS` (default 2). */
export function getQueue(): RunQueue {
  if (singleton === null) {
    const raw = Number.parseInt(process.env.MAX_CONCURRENT_RUNS ?? '', 10);
    singleton = new RunQueue(Number.isFinite(raw) && raw > 0 ? raw : 2);
  }
  return singleton;
}

export function resetQueue(): void {
  singleton = null;
}
