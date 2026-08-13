import type { ZodError, ZodType, ZodTypeDef } from 'zod';
import type { LlmConfig } from '../types/config.js';

/**
 * Minimal client for any OpenAI-compatible `/chat/completions` endpoint
 * (OpenRouter, Groq, OpenAI, Together, Ollama, vLLM, LM Studio...).
 *
 * Deliberately SDK-free: it uses global `fetch` (Node >= 22) so core carries no
 * provider dependency and can be pointed at a local model in tests.
 */

export type LlmRole = 'system' | 'user' | 'assistant';

/**
 * A piece of a multimodal message.
 *
 * The OpenAI-compatible shape for images is
 * `{ type: 'image_url', image_url: { url } }`, where `url` may be an `http(s)`
 * address or a `data:` URI. Screenshots live on the local disk and no provider
 * can fetch those, so this pipeline always sends base64 `data:` URIs. Every
 * OpenAI-compatible endpoint worth using accepts them — Google AI Studio,
 * OpenRouter and vLLM all do.
 */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'low' | 'high' | 'auto' } };

export interface LlmMessage {
  role: LlmRole;
  /**
   * A plain string for text-only messages — which is every message in every
   * stage but `vision`, and is what providers without vision support expect to
   * receive. Arrays are only used when an image is actually attached.
   */
  content: string | LlmContentPart[];
}

/** Wrap raw image bytes as a `data:` URI the chat API will accept. */
export function imagePart(
  bytes: Uint8Array,
  mimeType = 'image/png',
  detail: 'low' | 'high' | 'auto' = 'high',
): LlmContentPart {
  return {
    type: 'image_url',
    image_url: { url: `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`, detail },
  };
}

/** Text content of a message, whatever shape it arrived in. */
export function messageText(message: LlmMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

export interface CompleteOptions {
  /** Overrides `config.temperature` for this call. */
  temperature?: number;
  /** Provider `max_tokens`. Defaults to `config.maxOutputTokens` when omitted. */
  maxTokens?: number;
  /** Per-attempt wall clock budget. Defaults to 120s. */
  timeoutMs?: number;
  /** Caller cancellation. Aborting is never retried. */
  signal?: AbortSignal;
  /** Ask the provider for a JSON object (`response_format`). Set automatically by `completeJson`. */
  json?: boolean;
  stop?: string[];
  /** Provider-specific knobs merged into the request body (e.g. `top_p`, `provider`). */
  extraBody?: Record<string, unknown>;
}

export interface CompleteJsonOptions extends CompleteOptions {
  /**
   * Some endpoints (notably plain llama.cpp servers) reject `response_format`.
   * Set false to rely on prompt instructions alone.
   */
  useResponseFormat?: boolean;
}

export interface LlmClientDeps {
  /** Injectable for tests. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Injectable for tests so backoff does not really sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Default per-attempt timeout, ms. */
  timeoutMs?: number;
  /** First backoff step, ms. Doubles per attempt, full-jittered, capped. */
  backoffBaseMs?: number;
  /** Upper bound on any single backoff wait, ms. */
  backoffMaxMs?: number;
}

/** Base class for every error this module throws. */
export class LlmError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmError';
  }
}

/** Non-2xx response from the provider. */
export class LlmHttpError extends LlmError {
  readonly status: number;
  readonly body: string;
  /** Parsed `Retry-After`, ms, when the provider sent one. */
  readonly retryAfterMs: number | null;

  constructor(status: number, body: string, retryAfterMs: number | null) {
    super(`LLM request failed with HTTP ${status}: ${truncate(body, 500)}`);
    this.name = 'LlmHttpError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }

  /** 429 and transient 5xx are worth another attempt. */
  get retryable(): boolean {
    return RETRYABLE_STATUS.has(this.status);
  }
}

/** The attempt exceeded `timeoutMs` (as opposed to being cancelled by the caller). */
export class LlmTimeoutError extends LlmError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`LLM request timed out after ${timeoutMs}ms`);
    this.name = 'LlmTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** Transport-level failure: DNS, TLS, connection reset, malformed JSON envelope. */
export class LlmNetworkError extends LlmError {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'LlmNetworkError';
  }
}

/** The model answered, but the answer never satisfied the schema. */
export class LlmValidationError extends LlmError {
  /** Flattened Zod issues from the final attempt. */
  readonly issues: string;
  /** Raw model output from the final attempt, for debugging. */
  readonly raw: string;
  readonly attempts: number;

  constructor(issues: string, raw: string, attempts: number) {
    super(`LLM response failed schema validation after ${attempts} attempt(s):\n${issues}`);
    this.name = 'LlmValidationError';
    this.issues = issues;
    this.raw = raw;
    this.attempts = attempts;
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
/** How much of a rejected response we echo back when asking for a repair. */
const REPAIR_ECHO_LIMIT = 8_000;

interface ChatCompletionChoice {
  message?: { role?: string; content?: string | null };
  finish_reason?: string | null;
}

interface ChatCompletionResponse {
  choices?: ChatCompletionChoice[];
  error?: { message?: string; type?: string };
}

export class LlmClient {
  readonly config: LlmConfig;
  private readonly endpoint: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;

  constructor(config: LlmConfig, deps: LlmClientDeps = {}) {
    this.config = config;
    this.endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.doFetch = deps.fetch ?? globalThis.fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.defaultTimeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.backoffBaseMs = deps.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = deps.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  }

  /**
   * One completion, raw text out.
   *
   * Transport failures (429, transient 5xx, timeouts, socket errors) are retried
   * up to `config.maxRetries` extra times with full-jittered exponential backoff;
   * a `Retry-After` header always wins over the computed delay.
   */
  async complete(messages: readonly LlmMessage[], opts: CompleteOptions = {}): Promise<string> {
    if (messages.length === 0) throw new LlmError('complete() requires at least one message');

    const attempts = Math.max(0, this.config.maxRetries) + 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.request(messages, opts);
      } catch (error) {
        lastError = error;
        const isLast = attempt === attempts - 1;
        if (isLast || !isRetryable(error) || isAborted(opts.signal)) throw error;
        await this.sleep(this.backoffFor(error, attempt));
      }
    }

    throw lastError instanceof Error ? lastError : new LlmError('LLM request failed', { cause: lastError });
  }

  /**
   * Completion constrained to JSON and validated against `schema`.
   *
   * On a parse or validation failure the offending output plus the Zod error text
   * are appended to the conversation as an assistant/user pair and the model is
   * asked again, up to `config.maxRetries` extra times. Still failing throws
   * {@link LlmValidationError}.
   */
  /**
   * Model ids the provider advertises, via the OpenAI-compatible `GET /models`.
   *
   * Returns `null` when the provider does not implement the endpoint, so callers
   * can skip validation rather than block on a provider quirk. Never throws: a
   * failed pre-flight check must not be the reason a run dies.
   *
   * Exists because a mistyped model id previously surfaced as a mid-stage HTTP 404
   * on the first real call, after the crawl had already been paid for.
   */
  async listModels(): Promise<string[] | null> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/models`;
    try {
      const response = await this.doFetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.config.apiKey}` },
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      const data = (body as { data?: unknown })?.data;
      if (!Array.isArray(data)) return null;

      const ids: string[] = [];
      for (const entry of data) {
        const id = (entry as { id?: unknown })?.id;
        // Google returns fully-qualified ids like `models/gemini-3.6-flash`.
        if (typeof id === 'string') ids.push(id.replace(/^models\//, ''));
      }
      return ids.length > 0 ? ids : null;
    } catch {
      return null;
    }
  }

  // `ZodType<T, ZodTypeDef, unknown>` rather than `ZodSchema<T>`: the latter also
  // binds T to the schema's *input* type, which for any schema using `.default()`
  // makes every defaulted field optional in the result. We always want the parsed
  // output type, where defaults have been applied.
  async completeJson<T>(
    messages: readonly LlmMessage[],
    schema: ZodType<T, ZodTypeDef, unknown>,
    opts: CompleteJsonOptions = {},
  ): Promise<T> {
    const { useResponseFormat = true, ...rest } = opts;
    const conversation: LlmMessage[] = [...messages];
    const attempts = Math.max(0, this.config.maxRetries) + 1;

    let lastIssues = 'no response received';
    let lastRaw = '';

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const raw = await this.complete(conversation, { ...rest, json: useResponseFormat });
      lastRaw = raw;

      const extracted = extractJson(raw);
      if (!extracted.ok) {
        lastIssues = extracted.error;
      } else {
        const result = schema.safeParse(extracted.value);
        if (result.success) return result.data;
        lastIssues = formatZodError(result.error);
      }

      if (attempt < attempts - 1) {
        conversation.push(
          { role: 'assistant', content: truncate(raw, REPAIR_ECHO_LIMIT) },
          { role: 'user', content: repairMessage(lastIssues) },
        );
      }
    }

    throw new LlmValidationError(lastIssues, lastRaw, attempts);
  }

  private async request(messages: readonly LlmMessage[], opts: CompleteOptions): Promise<string> {
    if (isAborted(opts.signal)) throw opts.signal?.reason ?? new LlmError('Request aborted before it started');

    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: opts.temperature ?? this.config.temperature,
      stream: false,
      // Falls back to the configured ceiling rather than the provider's default.
      // Provider defaults are frequently a few thousand tokens, which silently
      // truncates a long spec file or eats a reasoning model's entire thinking
      // budget before it writes a line of the answer.
      max_tokens: opts.maxTokens ?? this.config.maxOutputTokens,
      ...(opts.stop === undefined ? {} : { stop: opts.stop }),
      ...(opts.json === true ? { response_format: { type: 'json_object' } } : {}),
      ...(opts.extraBody ?? {}),
    };

    try {
      let response: Response;
      try {
        response = await this.doFetch(this.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new LlmTimeoutError(timeoutMs);
        if (isAborted(opts.signal)) throw error;
        throw new LlmNetworkError(`LLM request to ${this.endpoint} failed: ${describe(error)}`, error);
      }

      if (!response.ok) {
        const text = await readBodySafely(response);
        throw new LlmHttpError(response.status, text, parseRetryAfter(response.headers.get('retry-after')));
      }

      let payload: ChatCompletionResponse;
      try {
        payload = (await response.json()) as ChatCompletionResponse;
      } catch (error) {
        if (timedOut) throw new LlmTimeoutError(timeoutMs);
        throw new LlmNetworkError(`LLM response was not valid JSON: ${describe(error)}`, error);
      }

      if (payload.error?.message !== undefined) {
        // Some gateways return 200 with an error envelope.
        throw new LlmError(`LLM provider returned an error: ${payload.error.message}`);
      }

      const choice = payload.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        const reason = choice?.finish_reason ?? 'unknown';
        throw new LlmError(`LLM returned no content (finish_reason: ${reason})`);
      }
      return content;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Retry-After wins; otherwise full-jittered exponential backoff, capped. */
  private backoffFor(error: unknown, attempt: number): number {
    if (error instanceof LlmHttpError && error.retryAfterMs !== null) {
      return Math.min(error.retryAfterMs, this.backoffMaxMs);
    }
    const ceiling = Math.min(this.backoffBaseMs * 2 ** attempt, this.backoffMaxMs);
    return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
  }
}

/** Read through a function so control-flow narrowing of `signal.aborted` cannot go stale. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof LlmHttpError) return error.retryable;
  if (error instanceof LlmTimeoutError) return true;
  if (error instanceof LlmNetworkError) return true;
  // Empty-content / provider error envelopes: one more roll of the dice is cheap.
  if (error instanceof LlmValidationError) return false;
  if (error instanceof LlmError) return true;
  return false;
}

/** `Retry-After` is either delta-seconds or an HTTP-date. Returns ms, or null. */
export function parseRetryAfter(header: string | null): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (value === '') return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));

  const when = Date.parse(value);
  if (Number.isNaN(when)) return null;
  return Math.max(0, when - Date.now());
}

interface ExtractOk {
  ok: true;
  value: unknown;
}
interface ExtractFail {
  ok: false;
  error: string;
}

/**
 * Pull a JSON value out of a model response. Tolerates markdown fences and
 * leading/trailing prose, because not every provider honours `response_format`.
 */
export function extractJson(raw: string): ExtractOk | ExtractFail {
  const candidates: string[] = [];
  const trimmed = raw.trim();
  candidates.push(trimmed);

  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
  const fencedBody = fenced?.[1];
  if (fencedBody !== undefined) candidates.push(fencedBody.trim());

  const sliced = sliceOutermost(trimmed);
  if (sliced !== null) candidates.push(sliced);

  for (const candidate of candidates) {
    if (candidate === '') continue;
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try the next shape
    }
  }
  return { ok: false, error: `response was not parseable JSON: ${truncate(trimmed, 300)}` };
}

/** Slice from the first `{`/`[` to the last matching `}`/`]`. */
function sliceOutermost(text: string): string | null {
  const firstObject = text.indexOf('{');
  const firstArray = text.indexOf('[');
  const candidates = [firstObject, firstArray].filter((i) => i >= 0);
  if (candidates.length === 0) return null;
  const start = Math.min(...candidates);
  const closing = text[start] === '{' ? '}' : ']';
  const end = text.lastIndexOf(closing);
  if (end <= start) return null;
  return text.slice(start, end + 1);
}

/** One line per Zod issue: `path: message`. Root-level issues use `<root>`. */
export function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `- ${path}: ${issue.message}`;
    })
    .join('\n');
}

function repairMessage(issues: string): string {
  return [
    'Your previous response did not validate against the required schema.',
    '',
    'Problems:',
    issues,
    '',
    'Return the corrected JSON object only. Fix every listed problem, keep all other',
    'content the same, do not add commentary, and do not wrap the JSON in markdown fences.',
  ].join('\n');
}

async function readBodySafely(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable response body>';
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}... [truncated ${text.length - max} chars]`;
}
