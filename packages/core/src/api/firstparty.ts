import type { ApiEndpoint, SiteInventory } from '../types/site.js';

/**
 * Separate the site's own API from everything else its pages happen to call.
 *
 * Network capture records every request the browser makes, which on a real site
 * is overwhelmingly not the site. Crawling demoqa produced nineteen endpoints:
 * two of them (`/BookStore/v1/Book`, `/BookStore/v1/Books`) belong to demoqa, and
 * seventeen belong to Google's ad stack and reCAPTCHA — `/pagead/ping`,
 * `/gampad/ads`, `/pcs/activeview`, `/recaptcha/api2/reload`. Left unfiltered,
 * the profile is told the site under test has an advertising API, the planner
 * writes cases against it, and the generator spends model calls producing tests
 * that hit Google's servers.
 *
 * Nothing is deleted. The raw inventory keeps every observation, because knowing
 * which third parties a site talks to is genuinely useful — it is only the
 * prompts and the generated suite that are filtered.
 */

/** Origin of a URL, or null if it will not parse. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Same registrable-ish host as the seed.
 *
 * Compared on the last two labels rather than the full host, so `api.example.com`
 * counts as the site's own API when the seed is `www.example.com`. That is a
 * heuristic and it is wrong for sites hosted under a public suffix with two
 * labels (`example.co.uk`), where it will be slightly too generous — a bias
 * chosen deliberately, since wrongly *including* one of the site's own endpoints
 * costs a redundant test, while wrongly excluding one costs real coverage.
 */
export function isFirstParty(url: string, seedUrl: string): boolean {
  const a = originOf(url);
  const b = originOf(seedUrl);
  if (a === null || b === null) return false;
  if (a === b) return true;

  const host = (origin: string): string[] => new URL(origin).hostname.split('.');
  const left = host(a);
  const right = host(b);
  if (left.length < 2 || right.length < 2) return false;
  return left.slice(-2).join('.') === right.slice(-2).join('.');
}

export interface EndpointSplit {
  firstParty: ApiEndpoint[];
  thirdParty: ApiEndpoint[];
}

/** Split captured endpoints by whether they belong to the site under test. */
export function splitEndpoints(inv: SiteInventory): EndpointSplit {
  const firstParty: ApiEndpoint[] = [];
  const thirdParty: ApiEndpoint[] = [];
  for (const endpoint of inv.endpoints) {
    // An endpoint from an OpenAPI document was published by the site itself, so
    // it is first-party by provenance whatever its host resolves to.
    const own = endpoint.source === 'openapi' || isFirstParty(endpoint.sampleUrl, inv.seedUrl);
    (own ? firstParty : thirdParty).push(endpoint);
  }
  return { firstParty, thirdParty };
}
