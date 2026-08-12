import type {
  LogEvent,
  LogLevel,
  NewProjectInput,
  ProjectConfig,
  ProjectPatch,
  ProjectSummary,
  RunRecord,
  RunStatus,
  SiteInventory,
  SiteProfile,
  SpecFile,
  StageName,
  TestDataSet,
  TestPlan,
} from './types';
import { LOG_LEVELS, RUN_STATUSES, STAGE_NAMES } from './types';

const API_BASE = '/api';

/** Thrown for any non-2xx response, or a response body that is not JSON. */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Turns anything thrown by fetch/JSON into a message safe to render. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Servers report failures as {error} or {message}; fall back to raw text. */
function extractErrorMessage(rawBody: string, status: number, statusText: string): string {
  if (rawBody) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      const record = asRecord(parsed);
      if (record) {
        const detail = record['error'] ?? record['message'];
        if (typeof detail === 'string' && detail.length > 0) return detail;
      }
    } catch {
      // Not JSON — fall through to the truncated raw body.
    }
    const trimmed = rawBody.trim();
    if (trimmed.length > 0 && trimmed.length <= 300) return trimmed;
  }
  return `${status} ${statusText || 'Request failed'}`;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal } = options;

  const init: RequestInit = { method, headers: { Accept: 'application/json' } };
  if (signal) init.signal = signal;
  if (body !== undefined) {
    init.headers = { ...init.headers, 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(`Cannot reach the API: ${errorMessage(err)}`, 0);
  }

  const text = await response.text();

  if (!response.ok) {
    throw new ApiError(extractErrorMessage(text, response.status, response.statusText), response.status);
  }

  if (text.trim().length === 0) {
    // 204 / empty body. Callers that expect nothing declare Promise<void>.
    return undefined as T;
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError('The API returned a body that is not valid JSON.', response.status);
  }
}

/* ------------------------------------------------------------------ projects */

export function listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
  return request<ProjectSummary[]>('/projects', { signal });
}

export function createProject(input: NewProjectInput): Promise<ProjectConfig> {
  return request<ProjectConfig>('/projects', { method: 'POST', body: input });
}

export function getProject(projectId: string, signal?: AbortSignal): Promise<ProjectConfig> {
  return request<ProjectConfig>(`/projects/${encodeURIComponent(projectId)}`, { signal });
}

export function updateProject(projectId: string, patch: ProjectPatch): Promise<ProjectConfig> {
  return request<ProjectConfig>(`/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    body: patch,
  });
}

export function deleteProject(projectId: string): Promise<void> {
  return request<void>(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
}

/* ---------------------------------------------------------------------- runs */

export function startRun(projectId: string, stage: StageName): Promise<RunRecord> {
  return request<RunRecord>(`/projects/${encodeURIComponent(projectId)}/runs`, {
    method: 'POST',
    body: { stage },
  });
}

export function listRuns(projectId: string, signal?: AbortSignal): Promise<RunRecord[]> {
  return request<RunRecord[]>(`/projects/${encodeURIComponent(projectId)}/runs`, { signal });
}

export function getRun(runId: string, signal?: AbortSignal): Promise<RunRecord> {
  return request<RunRecord>(`/runs/${encodeURIComponent(runId)}`, { signal });
}

export function cancelRun(runId: string): Promise<void> {
  return request<void>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}

/* ------------------------------------------------------------------ artifacts */

export function getInventory(projectId: string, signal?: AbortSignal): Promise<SiteInventory> {
  return request<SiteInventory>(`/projects/${encodeURIComponent(projectId)}/inventory`, { signal });
}

export function getProfile(projectId: string, signal?: AbortSignal): Promise<SiteProfile> {
  return request<SiteProfile>(`/projects/${encodeURIComponent(projectId)}/profile`, { signal });
}

export function getPlan(projectId: string, signal?: AbortSignal): Promise<TestPlan> {
  return request<TestPlan>(`/projects/${encodeURIComponent(projectId)}/plan`, { signal });
}

export function getTestData(projectId: string, signal?: AbortSignal): Promise<TestDataSet> {
  return request<TestDataSet>(`/projects/${encodeURIComponent(projectId)}/testdata`, { signal });
}

/**
 * The specs endpoint is the one response whose exact envelope is not pinned by
 * a core contract, so it is narrowed defensively: an array of files, or an
 * object with a `files`/`specs` array, each entry keyed by path/file/name and
 * content/source.
 */
export async function getSpecs(projectId: string, signal?: AbortSignal): Promise<SpecFile[]> {
  const raw = await request<unknown>(`/projects/${encodeURIComponent(projectId)}/specs`, { signal });
  return narrowSpecFiles(raw);
}

function narrowSpecFiles(raw: unknown): SpecFile[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else {
    const record = asRecord(raw);
    if (record) {
      const candidate = record['files'] ?? record['specs'];
      if (Array.isArray(candidate)) items = candidate;
    }
  }

  const files: SpecFile[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const path = firstString(record, ['path', 'file', 'name', 'relativePath']);
    if (path === null) continue;
    files.push({
      path,
      content: firstString(record, ['content', 'source', 'code', 'text']) ?? '',
      bytes: typeof record['bytes'] === 'number' ? record['bytes'] : typeof record['size'] === 'number' ? record['size'] : null,
      updatedAt: firstString(record, ['updatedAt', 'modifiedAt', 'mtime']),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

/** The Playwright HTML report is opened in a new tab, not fetched. */
export function reportUrl(projectId: string): string {
  return `${API_BASE}/projects/${encodeURIComponent(projectId)}/report`;
}

/* ----------------------------------------------------------------- SSE stream */

export interface RunStreamHandlers {
  onLog?: (event: LogEvent) => void;
  onStatus?: (run: RunRecord) => void;
  /** Connection dropped. EventSource retries on its own; this is informational. */
  onError?: (message: string) => void;
  onOpen?: () => void;
}

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value);
}

function isStageName(value: unknown): value is StageName {
  return typeof value === 'string' && (STAGE_NAMES as readonly string[]).includes(value);
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return null;
  }
}

/** `log` frames carry {ts, level, message}; runId is filled in locally. */
export function parseLogEvent(data: string, runId: string): LogEvent | null {
  const record = asRecord(parseJson(data));
  if (!record) return null;
  const message = record['message'];
  if (typeof message !== 'string') return null;
  const level = record['level'];
  const ts = record['ts'];
  const eventRunId = record['runId'];
  return {
    runId: typeof eventRunId === 'string' ? eventRunId : runId,
    ts: typeof ts === 'string' ? ts : new Date().toISOString(),
    level: isLogLevel(level) ? level : 'info',
    message,
  };
}

/** `status` frames carry a full RunRecord. */
export function parseRunRecord(data: string): RunRecord | null {
  const record = asRecord(parseJson(data));
  if (!record) return null;
  const { id, projectId, stage, status } = record;
  if (typeof id !== 'string' || typeof projectId !== 'string') return null;
  if (!isStageName(stage) || !isRunStatus(status)) return null;
  return {
    id,
    projectId,
    stage,
    status,
    startedAt: typeof record['startedAt'] === 'string' ? record['startedAt'] : null,
    finishedAt: typeof record['finishedAt'] === 'string' ? record['finishedAt'] : null,
    exitCode: typeof record['exitCode'] === 'number' ? record['exitCode'] : null,
    summary: typeof record['summary'] === 'string' ? record['summary'] : null,
    reportPath: typeof record['reportPath'] === 'string' ? record['reportPath'] : null,
  };
}

/**
 * Opens the SSE stream for a run. Returns an unsubscribe function; call it on
 * unmount or the browser keeps the connection (and the server keeps the run
 * subscriber) alive.
 */
export function subscribeToRun(runId: string, handlers: RunStreamHandlers): () => void {
  const source = new EventSource(`${API_BASE}/runs/${encodeURIComponent(runId)}/events`);

  const handleLog = (event: MessageEvent<string>): void => {
    const parsed = parseLogEvent(event.data, runId);
    if (parsed && handlers.onLog) handlers.onLog(parsed);
  };

  const handleStatus = (event: MessageEvent<string>): void => {
    const parsed = parseRunRecord(event.data);
    if (parsed && handlers.onStatus) handlers.onStatus(parsed);
  };

  const handleOpen = (): void => {
    if (handlers.onOpen) handlers.onOpen();
  };

  const handleError = (): void => {
    if (!handlers.onError) return;
    handlers.onError(
      source.readyState === EventSource.CLOSED
        ? 'Log stream closed.'
        : 'Log stream interrupted — reconnecting…',
    );
  };

  source.addEventListener('log', handleLog as EventListener);
  source.addEventListener('status', handleStatus as EventListener);
  source.addEventListener('open', handleOpen);
  source.addEventListener('error', handleError);

  return () => {
    source.removeEventListener('log', handleLog as EventListener);
    source.removeEventListener('status', handleStatus as EventListener);
    source.removeEventListener('open', handleOpen);
    source.removeEventListener('error', handleError);
    source.close();
  };
}
