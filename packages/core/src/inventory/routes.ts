/**
 * Route normalisation.
 *
 * Collapses dynamic-looking path segments (numeric ids, uuids, object ids, long
 * hashes, slugs that end in a hash) down to `:id` so that `/orders/1042` and
 * `/orders/1043` group into a single `/orders/:id` route pattern.
 *
 * Used for both `PageNode.routePattern` and `ApiEndpoint.urlPattern`.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{8,}$/i;
const NUMERIC_RE = /^[0-9]+$/;
const NUMERIC_WITH_UNITS_RE = /^[0-9]+[a-z]{0,3}$/i;
/** `blue-widget-9f8a7b6c` / `hello-world-120491` — a slug with a trailing hash. */
const SLUG_WITH_HASH_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*[-_](?:[0-9a-f]{6,}|[0-9]{4,})$/i;
/** Opaque tokens: long, mixed alphanumerics with no obvious word structure. */
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{16,}$/;
/** ISO-ish date segments: 2024-01-15 or 20240115. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Already-normalised placeholders coming from an OpenAPI spec. */
const PLACEHOLDER_RE = /^(?::[A-Za-z0-9_]+|\{[^}]*\}|<[^>]*>)$/;

const KNOWN_FILE_EXTENSIONS = new Set([
  'html',
  'htm',
  'php',
  'asp',
  'aspx',
  'jsp',
  'json',
  'xml',
  'txt',
  'css',
  'js',
  'rss',
  'atom',
  'pdf',
]);

function hasDigit(value: string): boolean {
  return /[0-9]/.test(value);
}

function hasLetter(value: string): boolean {
  return /[A-Za-z]/.test(value);
}

/** Splits `report.pdf` into `['report', 'pdf']`; returns `null` when there is no known extension. */
function splitExtension(segment: string): [string, string] | null {
  const dot = segment.lastIndexOf('.');
  if (dot <= 0 || dot === segment.length - 1) return null;
  const ext = segment.slice(dot + 1).toLowerCase();
  if (!KNOWN_FILE_EXTENSIONS.has(ext)) return null;
  return [segment.slice(0, dot), ext];
}

/** True when a single path segment looks like an identifier rather than a stable route name. */
export function isDynamicSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  if (PLACEHOLDER_RE.test(segment)) return true;
  if (NUMERIC_RE.test(segment)) return true;
  if (UUID_RE.test(segment)) return true;
  if (DATE_RE.test(segment)) return true;
  if (HEX_RE.test(segment) && hasDigit(segment)) return true;
  if (NUMERIC_WITH_UNITS_RE.test(segment) && hasDigit(segment) && segment.length <= 6 && hasLetter(segment)) {
    // e.g. `12h`, `30d` — pagination/window tokens.
    return true;
  }
  if (SLUG_WITH_HASH_RE.test(segment)) return true;
  if (OPAQUE_TOKEN_RE.test(segment) && hasDigit(segment) && hasLetter(segment) && !segment.includes('-')) {
    return true;
  }
  return false;
}

function normaliseSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Malformed escape sequence — keep the raw segment.
  }
  if (decoded.length === 0) return decoded;
  if (isDynamicSegment(decoded)) return ':id';

  const withExtension = splitExtension(decoded);
  if (withExtension) {
    const [stem, ext] = withExtension;
    if (isDynamicSegment(stem)) return `:id.${ext}`;
    return `${stem}.${ext}`;
  }
  return decoded;
}

/**
 * Normalises a URL (absolute or path-only) into a route pattern.
 *
 * Query strings and fragments are dropped; the pattern is always the path.
 * Trailing slashes are removed except for the root.
 */
export function normaliseRoute(url: string): string {
  const pathname = extractPathname(url);
  const segments = pathname.split('/');
  const normalised = segments.map((segment, index) => (index === 0 ? segment : normaliseSegment(segment)));
  let out = normalised.join('/');
  if (out.length === 0) out = '/';
  if (!out.startsWith('/')) out = `/${out}`;
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function extractPathname(url: string): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) return '/';
  try {
    return new URL(trimmed).pathname;
  } catch {
    // Not absolute — treat it as a path, stripping any query/fragment by hand.
    const withoutFragment = trimmed.split('#')[0] ?? '';
    const withoutQuery = withoutFragment.split('?')[0] ?? '';
    return withoutQuery.length === 0 ? '/' : withoutQuery;
  }
}

/** `https://x.test/a/b?q=1#f` -> `https://x.test/a/b` (used as the crawl visited-key). */
export function canonicaliseUrl(url: string, opts: { keepQuery?: boolean } = {}): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    if (opts.keepQuery === false) parsed.search = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }
    return parsed.toString();
  } catch {
    return url;
  }
}
