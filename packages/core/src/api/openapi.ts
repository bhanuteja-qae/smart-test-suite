import type { ApiEndpoint } from '../types/index.js';
import { normaliseRoute } from '../inventory/routes.js';

/** Conventional locations for a served OpenAPI/Swagger document. */
export const OPENAPI_PROBE_PATHS = [
  '/swagger.json',
  '/openapi.json',
  '/v3/api-docs',
  '/api-docs',
  '/swagger/v1/swagger.json',
] as const;

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;
type LowerMethod = (typeof HTTP_METHODS)[number];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** True when the parsed JSON is recognisably an OpenAPI 3 or Swagger 2 document. */
export function isOpenApiDocument(doc: unknown): doc is Json {
  if (!isRecord(doc)) return false;
  const hasVersion = typeof doc['openapi'] === 'string' || typeof doc['swagger'] === 'string';
  return hasVersion && isRecord(doc['paths']);
}

/** Resolves `$ref` pointers that live inside the same document. */
function resolveRef(doc: Json, node: unknown, seen: Set<string>): unknown {
  let current = node;
  let guard = 0;
  while (isRecord(current) && typeof current['$ref'] === 'string' && guard < 10) {
    guard += 1;
    const ref = current['$ref'];
    if (seen.has(ref) || !ref.startsWith('#/')) return {};
    seen.add(ref);
    let target: unknown = doc;
    for (const rawSegment of ref.slice(2).split('/')) {
      const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!isRecord(target)) return {};
      target = target[segment];
    }
    current = target;
  }
  return current;
}

/** Converts a JSON Schema into the same shape-only form the network capture emits. */
export function schemaToShape(doc: Json, schema: unknown, depth = 0, seen: Set<string> = new Set()): unknown {
  if (depth > 6) return 'object';
  const resolved = resolveRef(doc, schema, new Set(seen));
  if (!isRecord(resolved)) return null;

  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    const variants = resolved[key];
    if (Array.isArray(variants)) {
      if (key === 'allOf') {
        const merged: Record<string, unknown> = {};
        for (const variant of variants) {
          const shape = schemaToShape(doc, variant, depth + 1, seen);
          if (isRecord(shape)) Object.assign(merged, shape);
        }
        return merged;
      }
      const first = variants[0];
      if (first !== undefined) return schemaToShape(doc, first, depth + 1, seen);
    }
  }

  const type = asString(resolved['type']);
  if (type === 'array' || isRecord(resolved['items'])) {
    const items = resolved['items'];
    if (items === undefined) return [];
    return [schemaToShape(doc, items, depth + 1, seen)];
  }

  const properties = resolved['properties'];
  if (isRecord(properties)) {
    const out: Record<string, unknown> = {};
    for (const [name, sub] of Object.entries(properties).slice(0, 60)) {
      out[name] = schemaToShape(doc, sub, depth + 1, seen);
    }
    return out;
  }

  switch (type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'object':
      return {};
    default:
      return resolved['type'] === undefined ? null : 'string';
  }
}

/** Swagger 2 `basePath` / OpenAPI 3 `servers[0].url`, as a path prefix. */
function basePathOf(doc: Json, baseUrl: string): string {
  const swaggerBase = asString(doc['basePath']);
  if (swaggerBase !== null && swaggerBase.length > 0) return swaggerBase.replace(/\/$/, '');
  const servers = doc['servers'];
  if (Array.isArray(servers)) {
    const first = servers[0];
    if (isRecord(first)) {
      const url = asString(first['url']);
      if (url !== null && url.length > 0) {
        try {
          return new URL(url, baseUrl).pathname.replace(/\/$/, '');
        } catch {
          return url.startsWith('/') ? url.replace(/\/$/, '') : '';
        }
      }
    }
  }
  return '';
}

function jsonContentSchema(doc: Json, content: unknown): { contentType: string | null; schema: unknown } {
  if (!isRecord(content)) return { contentType: null, schema: undefined };
  const preferred = Object.keys(content).find((type) => type.toLowerCase().includes('json')) ?? Object.keys(content)[0];
  if (preferred === undefined) return { contentType: null, schema: undefined };
  const media = content[preferred];
  return {
    contentType: preferred,
    schema: isRecord(media) ? media['schema'] : undefined,
  };
}

function successStatusOf(responses: unknown): number | null {
  if (!isRecord(responses)) return null;
  const codes = Object.keys(responses)
    .map((code) => Number.parseInt(code, 10))
    .filter((code) => Number.isFinite(code) && code >= 100 && code < 600)
    .sort((a, b) => a - b);
  const success = codes.find((code) => code >= 200 && code < 300);
  return success ?? codes[0] ?? null;
}

function responseSchema(doc: Json, responses: unknown, status: number | null): unknown {
  if (!isRecord(responses) || status === null) return undefined;
  const entry = resolveRef(doc, responses[String(status)], new Set());
  if (!isRecord(entry)) return undefined;
  // OpenAPI 3
  const fromContent = jsonContentSchema(doc, entry['content']);
  if (fromContent.schema !== undefined) return fromContent.schema;
  // Swagger 2
  return entry['schema'];
}

/** Converts an OpenAPI/Swagger document into the inventory's endpoint model. */
export function openApiToEndpoints(doc: unknown, baseUrl: string): ApiEndpoint[] {
  if (!isOpenApiDocument(doc)) return [];
  const paths = doc['paths'];
  if (!isRecord(paths)) return [];

  const base = basePathOf(doc, baseUrl);
  const globalSecurity = Array.isArray(doc['security']) && doc['security'].length > 0;
  const out: ApiEndpoint[] = [];
  const seen = new Set<string>();

  for (const [rawPath, pathItemRaw] of Object.entries(paths)) {
    const pathItem = resolveRef(doc, pathItemRaw, new Set());
    if (!isRecord(pathItem)) continue;

    for (const method of HTTP_METHODS) {
      const operationRaw = pathItem[method];
      if (!isRecord(operationRaw)) continue;
      const operation = resolveRef(doc, operationRaw, new Set());
      if (!isRecord(operation)) continue;

      const fullPath = `${base}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`;
      const urlPattern = normaliseRoute(fullPath.replace(/\{[^}]*\}/g, ':id'));
      const upper = method.toUpperCase() as Uppercase<LowerMethod>;
      const key = `${upper} ${urlPattern}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let sampleUrl = fullPath;
      try {
        sampleUrl = new URL(fullPath.replace(/\{[^}]*\}/g, '1'), baseUrl).toString();
      } catch {
        sampleUrl = fullPath;
      }

      // Request body: OpenAPI 3 `requestBody`, Swagger 2 `body` parameter.
      let requestContentType: string | null = null;
      let requestShape: unknown | null = null;
      const requestBody = resolveRef(doc, operation['requestBody'], new Set());
      if (isRecord(requestBody)) {
        const { contentType, schema } = jsonContentSchema(doc, requestBody['content']);
        requestContentType = contentType;
        if (schema !== undefined) requestShape = schemaToShape(doc, schema);
      } else {
        const parameters = operation['parameters'];
        if (Array.isArray(parameters)) {
          for (const parameterRaw of parameters) {
            const parameter = resolveRef(doc, parameterRaw, new Set());
            if (!isRecord(parameter) || parameter['in'] !== 'body') continue;
            requestContentType = 'application/json';
            requestShape = schemaToShape(doc, parameter['schema']);
            break;
          }
        }
      }

      const status = successStatusOf(operation['responses']);
      const responseShapeSchema = responseSchema(doc, operation['responses'], status);
      const security = operation['security'];
      const requiresAuth = Array.isArray(security) ? security.length > 0 : globalSecurity;

      out.push({
        method: upper,
        urlPattern,
        sampleUrl,
        source: 'openapi',
        requestContentType,
        requestShape,
        responseStatus: status,
        responseShape: responseShapeSchema === undefined ? null : schemaToShape(doc, responseShapeSchema),
        requiresAuth,
        mutating: upper !== 'GET' && upper !== 'HEAD' && upper !== 'OPTIONS',
      });
    }
  }

  return out;
}

export interface OpenApiProbeOptions {
  userAgent?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onLog?: (level: string, message: string) => void;
  /** Extra paths to try before the conventional ones. */
  extraPaths?: string[];
}

export interface OpenApiProbeResult {
  specUrl: string | null;
  endpoints: ApiEndpoint[];
}

/** Probes the conventional spec locations on `origin`. Never throws. */
export async function probeOpenApi(origin: string, options: OpenApiProbeOptions = {}): Promise<OpenApiProbeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const onLog = options.onLog ?? ((): void => undefined);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const candidates = [...(options.extraPaths ?? []), ...OPENAPI_PROBE_PATHS];

  for (const path of candidates) {
    let url: string;
    try {
      url = new URL(path, origin).toString();
    } catch {
      continue;
    }
    try {
      const response = await doFetch(url, {
        headers: {
          accept: 'application/json,*/*',
          ...(options.userAgent === undefined ? {} : { 'user-agent': options.userAgent }),
          ...(options.headers ?? {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) continue;
      const text = await response.text();
      if (text.length === 0 || text.length > 8_000_000) continue;
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isOpenApiDocument(doc)) continue;
      const endpoints = openApiToEndpoints(doc, url);
      onLog('info', `openapi: found spec at ${url} (${endpoints.length} endpoints)`);
      return { specUrl: url, endpoints };
    } catch {
      // Network error / timeout on this candidate — try the next one.
    }
  }

  onLog('debug', `openapi: no spec found on ${origin}`);
  return { specUrl: null, endpoints: [] };
}
