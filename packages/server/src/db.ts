import Database from 'better-sqlite3';
import { ProjectConfig, RunStatus, StageName } from '@sts/core/types';
import type { LogEvent, RunRecord } from '@sts/core/types';
import { dbPath, ensureDataDir } from './paths.js';

type DatabaseHandle = InstanceType<typeof Database>;

/** A log line as persisted: a {@link LogEvent} plus its monotonic row id. */
export type StoredLog = LogEvent & { id: number };

/** A log line before it has an id. */
export type NewLog = LogEvent;

export type LogLevel = LogEvent['level'];

export interface NewRun {
  id: string;
  projectId: string;
  stage: StageName;
  status?: RunStatus;
}

export interface RunPatch {
  status?: RunStatus;
  startedAt?: string | null;
  finishedAt?: string | null;
  exitCode?: number | null;
  summary?: string | null;
  reportPath?: string | null;
}

export interface LogQuery {
  /** Only return rows with `id` strictly greater than this. */
  afterId?: number;
  limit?: number;
}

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running'];

export function isTerminalStatus(status: RunStatus): boolean {
  return !ACTIVE_RUN_STATUSES.includes(status);
}

// --- internal state -------------------------------------------------------

interface ProjectRow {
  id: string;
  name: string;
  target_url: string;
  config_json: string;
  created_at: string;
}

interface RunRow {
  id: string;
  project_id: string;
  stage: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  summary: string | null;
  report_path: string | null;
}

interface LogRow {
  id: number;
  run_id: string;
  ts: string;
  level: string;
  message: string;
}

let handle: DatabaseHandle | null = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  target_url  TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL,
  status      TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  exit_code   INTEGER,
  summary     TEXT,
  report_path TEXT
);

CREATE TABLE IF NOT EXISTS logs (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id  TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts      TEXT NOT NULL,
  level   TEXT NOT NULL,
  message TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_project_id ON runs(project_id);
CREATE INDEX IF NOT EXISTS idx_logs_run_id ON logs(run_id);
`;

function db(): DatabaseHandle {
  if (handle === null) {
    throw new Error('Database not initialised. Call initDb() during boot.');
  }
  return handle;
}

/**
 * Opens the sqlite file (creating the directory and the schema if absent) and
 * returns the resolved file path. Idempotent.
 */
export function initDb(file?: string): string {
  if (handle !== null) return handle.name;
  ensureDataDir();
  const resolved = file ?? dbPath();
  const instance = new Database(resolved);
  instance.pragma('journal_mode = WAL');
  instance.pragma('synchronous = NORMAL');
  instance.pragma('foreign_keys = ON');
  instance.exec(SCHEMA);
  handle = instance;
  return resolved;
}

export function closeDb(): void {
  if (handle !== null) {
    handle.close();
    handle = null;
  }
}

export function isDbOpen(): boolean {
  return handle !== null;
}

// --- mapping --------------------------------------------------------------

function toProject(row: ProjectRow): ProjectConfig {
  const parsed = ProjectConfig.safeParse(JSON.parse(row.config_json));
  if (parsed.success) return parsed.data;
  // Config written by an older schema version: fall back to the columns so the
  // dashboard can still list (and the user can delete) the project.
  return {
    id: row.id,
    name: row.name,
    targetUrl: row.target_url,
    crawl: ProjectConfig.shape.crawl.parse(undefined),
    auth: { mode: 'none' },
    allowWrites: false,
    healEnabled: false,
    browsers: ['chromium'],
    createdAt: row.created_at,
  };
}

function toRun(row: RunRow): RunRecord {
  const stage = StageName.safeParse(row.stage);
  const status = RunStatus.safeParse(row.status);
  return {
    id: row.id,
    projectId: row.project_id,
    stage: stage.success ? stage.data : 'crawl',
    status: status.success ? status.data : 'error',
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    exitCode: row.exit_code,
    summary: row.summary,
    reportPath: row.report_path,
  };
}

function toLog(row: LogRow): StoredLog {
  const level = row.level;
  return {
    id: row.id,
    runId: row.run_id,
    ts: row.ts,
    level:
      level === 'debug' || level === 'info' || level === 'warn' || level === 'error'
        ? level
        : 'info',
    message: row.message,
  };
}

// --- projects -------------------------------------------------------------

export function listProjects(): ProjectConfig[] {
  const rows = db()
    .prepare('SELECT * FROM projects ORDER BY created_at DESC, id ASC')
    .all() as ProjectRow[];
  return rows.map(toProject);
}

export function getProject(id: string): ProjectConfig | null {
  const row = db().prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
  return row === undefined ? null : toProject(row);
}

export function projectExists(id: string): boolean {
  const row = db().prepare('SELECT 1 AS present FROM projects WHERE id = ?').get(id) as
    | { present: number }
    | undefined;
  return row !== undefined;
}

export function insertProject(config: ProjectConfig): ProjectConfig {
  db()
    .prepare(
      `INSERT INTO projects (id, name, target_url, config_json, created_at)
       VALUES (@id, @name, @targetUrl, @configJson, @createdAt)`,
    )
    .run({
      id: config.id,
      name: config.name,
      targetUrl: config.targetUrl,
      configJson: JSON.stringify(config),
      createdAt: config.createdAt,
    });
  return config;
}

export function updateProject(config: ProjectConfig): ProjectConfig {
  db()
    .prepare(
      `UPDATE projects
          SET name = @name, target_url = @targetUrl, config_json = @configJson
        WHERE id = @id`,
    )
    .run({
      id: config.id,
      name: config.name,
      targetUrl: config.targetUrl,
      configJson: JSON.stringify(config),
    });
  return config;
}

/** Deletes the project and (via ON DELETE CASCADE) its runs and logs. */
export function deleteProject(id: string): boolean {
  const info = db().prepare('DELETE FROM projects WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- runs -----------------------------------------------------------------

export function insertRun(run: NewRun): RunRecord {
  const record: RunRecord = {
    id: run.id,
    projectId: run.projectId,
    stage: run.stage,
    status: run.status ?? 'queued',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    summary: null,
    reportPath: null,
  };
  db()
    .prepare(
      `INSERT INTO runs (id, project_id, stage, status, started_at, finished_at, exit_code, summary, report_path)
       VALUES (@id, @projectId, @stage, @status, NULL, NULL, NULL, NULL, NULL)`,
    )
    .run({
      id: record.id,
      projectId: record.projectId,
      stage: record.stage,
      status: record.status,
    });
  return record;
}

export function getRun(id: string): RunRecord | null {
  const row = db().prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
  return row === undefined ? null : toRun(row);
}

export function listRunsByProject(projectId: string, limit = 200): RunRecord[] {
  const rows = db()
    .prepare(
      `SELECT * FROM runs
        WHERE project_id = ?
        ORDER BY COALESCE(started_at, '') DESC, rowid DESC
        LIMIT ?`,
    )
    .all(projectId, limit) as RunRow[];
  return rows.map(toRun);
}

/**
 * Most recent run per project, keyed by project id. One query, so the project
 * list does not turn into N+1.
 */
export function latestRunByProject(): Map<string, RunRecord> {
  const rows = db()
    .prepare(
      `SELECT r.* FROM runs r
         JOIN (SELECT project_id, MAX(rowid) AS newest FROM runs GROUP BY project_id) latest
           ON r.rowid = latest.newest`,
    )
    .all() as RunRow[];
  const out = new Map<string, RunRecord>();
  for (const row of rows) out.set(row.project_id, toRun(row));
  return out;
}

export function listActiveRuns(): RunRecord[] {
  const rows = db()
    .prepare(`SELECT * FROM runs WHERE status IN ('queued', 'running') ORDER BY rowid ASC`)
    .all() as RunRow[];
  return rows.map(toRun);
}

export function updateRun(id: string, patch: RunPatch): RunRecord | null {
  const assignments: string[] = [];
  const params: Record<string, string | number | null> = { id };
  const columns: Record<keyof RunPatch, string> = {
    status: 'status',
    startedAt: 'started_at',
    finishedAt: 'finished_at',
    exitCode: 'exit_code',
    summary: 'summary',
    reportPath: 'report_path',
  };
  for (const key of Object.keys(columns) as (keyof RunPatch)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    assignments.push(`${columns[key]} = @${key}`);
    params[key] = value;
  }
  if (assignments.length > 0) {
    db()
      .prepare(`UPDATE runs SET ${assignments.join(', ')} WHERE id = @id`)
      .run(params);
  }
  return getRun(id);
}

/**
 * Called at boot: a run still marked queued/running belongs to a process that
 * no longer exists, so it can never finish. Mark it errored.
 */
export function failStaleRuns(reason = 'Server restarted while this run was in flight.'): number {
  const now = new Date().toISOString();
  const info = db()
    .prepare(
      `UPDATE runs
          SET status = 'error',
              finished_at = COALESCE(finished_at, @now),
              summary = COALESCE(summary, @reason)
        WHERE status IN ('queued', 'running')`,
    )
    .run({ now, reason });
  return info.changes;
}

// --- logs -----------------------------------------------------------------

export function appendLog(entry: NewLog): StoredLog {
  const first = appendLogs([entry])[0];
  if (first === undefined) throw new Error('appendLog: insert produced no row');
  return first;
}

/** Inserts a batch in a single transaction and returns the rows with their ids. */
export function appendLogs(entries: readonly NewLog[]): StoredLog[] {
  if (entries.length === 0) return [];
  const statement = db().prepare(
    'INSERT INTO logs (run_id, ts, level, message) VALUES (@runId, @ts, @level, @message)',
  );
  const insertAll = db().transaction((batch: readonly NewLog[]): StoredLog[] => {
    const out: StoredLog[] = [];
    for (const entry of batch) {
      const info = statement.run({
        runId: entry.runId,
        ts: entry.ts,
        level: entry.level,
        message: entry.message,
      });
      out.push({ ...entry, id: Number(info.lastInsertRowid) });
    }
    return out;
  });
  return insertAll(entries);
}

export function listLogs(runId: string, query: LogQuery = {}): StoredLog[] {
  const limit = Math.min(Math.max(query.limit ?? 5000, 1), 50_000);
  const afterId = query.afterId ?? 0;
  const rows = db()
    .prepare('SELECT * FROM logs WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
    .all(runId, afterId, limit) as LogRow[];
  return rows.map(toLog);
}

export function countLogs(runId: string): number {
  const row = db().prepare('SELECT COUNT(*) AS n FROM logs WHERE run_id = ?').get(runId) as
    | { n: number }
    | undefined;
  return row?.n ?? 0;
}
