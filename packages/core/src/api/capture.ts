import type { Page, Request, Response } from 'playwright';
import type { ApiEndpoint } from '../types/index.js';
import { normaliseRoute } from '../inventory/routes.js';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

/** Resource types that are API traffic rather than page assets. */
const API_RESOURCE_TYPES = new Set(['xhr', 'fetch']);

const AUTH_COOKIE_HINTS = ['session', 'sess', 'token', 'jwt', 'auth', 'sid', 'identity', 'login'];
const AUTH_HEADERS = ['authorization', 'x-api-key', 'x-auth-token', 'x-access-token', 'x-csrf-token'];

const MAX_BODY_BYTES = 512 * 1024;
const MAX_SHAPE_DEPTH = 6;
const MAX_SHAPE_KEYS = 60;

function isHttpMethod(value: string): value is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(value);
}

/**
 * Replaces every scalar with its type name so no real payload data is ever
 * persisted: `{ "email": "a@b.c", "age": 31 }` -> `{ "email": "string", "age": "number" }`.
 */
export function shapeOf(value: unknown, depth = 0): unknown {
  if (value === null) return 'null';
  if (depth >= MAX_SHAPE_DEPTH) return typeof value === 'object' ? 'object' : typeof value;
  if (Array.isArray(value)) {
    const first = value[0];
    return first === undefined ? [] : [shapeOf(first, depth + 1)];
  }
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'undefined':
      return 'null';
    case 'object': {
      const out: Record<string, unknown> = {};
      const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_SHAPE_KEYS);
      for (const [key, nested] of entries) out[key] = shapeOf(nested, depth + 1);
      return out;
    }
    default:
      return 'string';
  }
}

/** Parses a body string into a shape-only structure; returns null when it is not JSON. */
export function shapeFromBody(body: string | null, contentType: string | null): unknown | null {
  if (body === null || body.length === 0) return null;
  if (body.length > MAX_BODY_BYTES) return null;
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('json') || /^\s*[[{]/.test(body)) {
    try {
      return shapeOf(JSON.parse(body));
    } catch {
      return null;
    }
  }
  if (type.includes('application/x-www-form-urlencoded')) {
    const out: Record<string, unknown> = {};
    for (const [key] of new URLSearchParams(body)) out[key] = 'string';
    return Object.keys(out).length > 0 ? out : null;
  }
  return null;
}

function headerValue(headers: Record<string, string>, name: string): string | null {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

function looksAuthenticated(headers: Record<string, string>): boolean {
  for (const name of AUTH_HEADERS) {
    const value = headerValue(headers, name);
    if (value !== null && value.trim().length > 0) return true;
  }
  const cookie = headerValue(headers, 'cookie');
  if (cookie !== null) {
    const lower = cookie.toLowerCase();
    if (AUTH_COOKIE_HINTS.some((hint) => lower.includes(hint))) return true;
  }
  return false;
}

export interface ApiCaptureOptions {
  /** Only record calls to these origins. Empty/omitted means record every origin. */
  origins?: string[];
  onLog?: (level: string, message: string) => void;
}

/**
 * Records XHR/fetch traffic seen by any page it is attached to and normalises
 * it into {@link ApiEndpoint}s. Page assets (document, css, images, fonts,
 * scripts, media) are ignored.
 */
export class ApiCapture {
  private readonly endpointsByKey = new Map<string, ApiEndpoint>();
  private readonly pending = new Set<Promise<void>>();
  private readonly origins: Set<string>;
  private readonly onLog: (level: string, message: string) => void;

  constructor(options: ApiCaptureOptions = {}) {
    this.origins = new Set(options.origins ?? []);
    this.onLog = options.onLog ?? ((): void => undefined);
  }

  /** Attaches the response listener to a page. Safe to call for every crawled page. */
  attach(page: Page): void {
    page.on('response', (response: Response) => {
      const task = this.record(response).catch(() => undefined);
      this.pending.add(task);
      void task.finally(() => {
        this.pending.delete(task);
      });
    });
  }

  /** Waits for in-flight body reads started by the listeners. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled(Array.from(this.pending));
    }
  }

  list(): ApiEndpoint[] {
    return Array.from(this.endpointsByKey.values()).sort((a, b) =>
      a.urlPattern === b.urlPattern ? a.method.localeCompare(b.method) : a.urlPattern.localeCompare(b.urlPattern),
    );
  }

  private inScope(url: string): boolean {
    if (this.origins.size === 0) return true;
    try {
      return this.origins.has(new URL(url).origin);
    } catch {
      return false;
    }
  }

  private async record(response: Response): Promise<void> {
    const request: Request = response.request();
    if (!API_RESOURCE_TYPES.has(request.resourceType())) return;

    const url = request.url();
    if (!/^https?:/i.test(url)) return;
    if (!this.inScope(url)) return;

    const rawMethod = request.method().toUpperCase();
    if (!isHttpMethod(rawMethod)) return;
    const method: HttpMethod = rawMethod;

    let headers: Record<string, string> = {};
    try {
      headers = await request.allHeaders();
    } catch {
      headers = request.headers();
    }

    const requestContentType = headerValue(headers, 'content-type');
    let requestShape: unknown | null = null;
    try {
      requestShape = shapeFromBody(request.postData(), requestContentType);
    } catch {
      requestShape = null;
    }

    let responseShape: unknown | null = null;
    const responseContentType = await this.safeResponseContentType(response);
    if (responseContentType !== null && responseContentType.toLowerCase().includes('json')) {
      try {
        const body = await response.text();
        responseShape = shapeFromBody(body, responseContentType);
      } catch {
        responseShape = null;
      }
    }

    const urlPattern = normaliseRoute(url);
    const key = `${method} ${urlPattern}`;
    const endpoint: ApiEndpoint = {
      method,
      urlPattern,
      sampleUrl: url,
      source: 'networkCapture',
      requestContentType,
      requestShape,
      responseStatus: response.status(),
      responseShape,
      requiresAuth: looksAuthenticated(headers),
      mutating: method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS',
    };

    const existing = this.endpointsByKey.get(key);
    if (existing === undefined) {
      this.endpointsByKey.set(key, endpoint);
      this.onLog('debug', `api: ${method} ${urlPattern} -> ${endpoint.responseStatus ?? '?'}`);
      return;
    }
    // Merge: keep the richest observation of the same endpoint.
    this.endpointsByKey.set(key, {
      ...existing,
      requestContentType: existing.requestContentType ?? endpoint.requestContentType,
      requestShape: existing.requestShape ?? endpoint.requestShape,
      responseShape: existing.responseShape ?? endpoint.responseShape,
      responseStatus: existing.responseStatus ?? endpoint.responseStatus,
      requiresAuth: existing.requiresAuth || endpoint.requiresAuth,
    });
  }

  private async safeResponseContentType(response: Response): Promise<string | null> {
    try {
      const headers = await response.allHeaders();
      return headerValue(headers, 'content-type');
    } catch {
      return null;
    }
  }
}

/** Convenience wrapper: create a capture and attach it to one page. */
export function attachApiCapture(page: Page, options: ApiCaptureOptions = {}): ApiCapture {
  const capture = new ApiCapture(options);
  capture.attach(page);
  return capture;
}
