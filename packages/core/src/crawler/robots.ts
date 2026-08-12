/**
 * Minimal robots.txt fetcher/parser. No external dependency.
 *
 * Handles the directives that matter for a crawler: User-agent, Disallow,
 * Allow, Sitemap. Group selection follows the usual convention — the most
 * specific matching User-agent group wins, falling back to `*`; within a group
 * the longest matching path rule wins, and Allow beats Disallow on a tie.
 */

export interface RobotsRule {
  /** Raw path pattern as written in robots.txt, may contain `*` and `$`. */
  pattern: string;
  allow: boolean;
  matcher: RegExp;
  /** Pattern length, used for longest-match precedence. */
  specificity: number;
}

export interface ParsedRobots {
  /** Rules for the user agent the parse was performed for. */
  rules: RobotsRule[];
  sitemaps: string[];
  /** Crawl-delay in seconds for the selected group, when present. */
  crawlDelaySeconds: number | null;
}

/** Escapes regex metacharacters except `*`, which robots.txt uses as a wildcard. */
function patternToRegExp(pattern: string): RegExp {
  const endAnchored = pattern.endsWith('$');
  const body = endAnchored ? pattern.slice(0, -1) : pattern;
  const escaped = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}${endAnchored ? '$' : ''}`);
}

/**
 * Parses robots.txt content and returns the rules that apply to `userAgent`.
 * Sitemap directives are group-independent and always returned.
 */
export function parseRobotsTxt(content: string, userAgent: string): ParsedRobots {
  const uaToken = userAgent.split('/')[0]?.trim().toLowerCase() ?? '*';
  const sitemaps: string[] = [];
  /** agentToken -> rules */
  const groups = new Map<string, RobotsRule[]>();
  const delays = new Map<string, number>();

  let currentAgents: string[] = [];
  /** True while consecutive `User-agent:` lines are being accumulated. */
  let collectingAgents = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'sitemap') {
      if (value.length > 0) sitemaps.push(value);
      continue;
    }

    if (field === 'user-agent') {
      if (!collectingAgents) {
        currentAgents = [];
        collectingAgents = true;
      }
      const token = value.toLowerCase();
      if (token.length > 0) {
        currentAgents.push(token);
        if (!groups.has(token)) groups.set(token, []);
      }
      continue;
    }

    collectingAgents = false;
    if (currentAgents.length === 0) continue;

    if (field === 'crawl-delay') {
      const seconds = Number.parseFloat(value);
      if (Number.isFinite(seconds)) {
        for (const agent of currentAgents) delays.set(agent, seconds);
      }
      continue;
    }

    if (field !== 'allow' && field !== 'disallow') continue;
    // `Disallow:` with an empty value means "allow everything" and adds no rule.
    if (field === 'disallow' && value.length === 0) continue;
    if (value.length === 0) continue;

    const rule: RobotsRule = {
      pattern: value,
      allow: field === 'allow',
      matcher: patternToRegExp(value),
      specificity: value.replace(/\*$/, '').length,
    };
    for (const agent of currentAgents) {
      groups.get(agent)?.push(rule);
    }
  }

  const selected = selectGroup(groups, uaToken);
  return {
    rules: selected ? (groups.get(selected) ?? []) : [],
    sitemaps,
    crawlDelaySeconds: selected ? (delays.get(selected) ?? null) : null,
  };
}

/** Longest user-agent token that is a prefix of ours; `*` is the fallback. */
function selectGroup(groups: Map<string, RobotsRule[]>, uaToken: string): string | null {
  let best: string | null = null;
  for (const agent of groups.keys()) {
    if (agent === '*') continue;
    if (!uaToken.startsWith(agent)) continue;
    if (best === null || agent.length > best.length) best = agent;
  }
  if (best !== null) return best;
  return groups.has('*') ? '*' : null;
}

export interface RobotsOptions {
  userAgent: string;
  /** Overridable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * The parsed robots.txt for one origin, plus the allow/deny decision function.
 * When robots.txt is missing or unreachable everything is allowed.
 */
export class Robots {
  readonly origin: string;
  readonly found: boolean;
  readonly sitemaps: string[];
  readonly crawlDelaySeconds: number | null;
  private readonly rules: RobotsRule[];

  constructor(origin: string, parsed: ParsedRobots, found: boolean) {
    this.origin = origin;
    this.found = found;
    this.rules = parsed.rules;
    this.sitemaps = parsed.sitemaps;
    this.crawlDelaySeconds = parsed.crawlDelaySeconds;
  }

  static empty(origin: string): Robots {
    return new Robots(origin, { rules: [], sitemaps: [], crawlDelaySeconds: null }, false);
  }

  /** True when the crawler may fetch `url`. Other origins are always allowed here. */
  isAllowed(url: string): boolean {
    if (this.rules.length === 0) return true;
    let path: string;
    try {
      const parsed = new URL(url, this.origin);
      if (parsed.origin !== this.origin) return true;
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      return true;
    }
    if (path.length === 0) path = '/';

    let winner: RobotsRule | null = null;
    for (const rule of this.rules) {
      if (!rule.matcher.test(path)) continue;
      if (
        winner === null ||
        rule.specificity > winner.specificity ||
        (rule.specificity === winner.specificity && rule.allow && !winner.allow)
      ) {
        winner = rule;
      }
    }
    return winner === null ? true : winner.allow;
  }
}

/** Fetches and parses `<origin>/robots.txt`. Never throws. */
export async function fetchRobots(origin: string, opts: RobotsOptions): Promise<Robots> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = new URL('/robots.txt', origin).toString();
  try {
    const response = await doFetch(url, {
      headers: { 'user-agent': opts.userAgent, accept: 'text/plain,*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!response.ok) return Robots.empty(origin);
    const text = await response.text();
    // A robots.txt that is actually an HTML error page is not a robots.txt.
    if (/^\s*</.test(text)) return Robots.empty(origin);
    return new Robots(origin, parseRobotsTxt(text, opts.userAgent), true);
  } catch {
    return Robots.empty(origin);
  }
}
