import type { PageNode, TestCase } from '../types/index.js';

/**
 * Console-health checks are pure boilerplate: attach listeners, navigate, assert
 * nothing was reported. Asking an LLM to write that invited the failure mode this
 * module exists to remove — a spec titled "loads without critical failures" that
 * only asserted a link was visible, passing green on a page with two real
 * `pageerror`s the crawler had already recorded.
 *
 * Deterministic rendering makes the assertion impossible to get wrong, and costs
 * one fewer LLM call.
 */

/** Path to navigate to, relative to the config `baseURL`. */
function pathOf(page: PageNode): string {
  try {
    const url = new URL(page.url);
    return `${url.pathname}${url.search}`;
  } catch {
    return page.routePattern;
  }
}

function literal(value: string): string {
  return JSON.stringify(value);
}

/**
 * Render the generated block for one console-category case.
 *
 * The assertion is strict — zero console errors, zero 4xx/5xx — so problems the
 * crawl already saw surface as failures rather than being silently tolerated.
 * Anything the crawl recorded is listed in a comment so a reader knows the test
 * is expected to fail today and why.
 */
export function renderConsoleBlock(testCase: TestCase, page: PageNode): string {
  const path = pathOf(page);
  const lines: string[] = [];

  lines.push(`// @generated-start ${testCase.id}`);

  if (page.consoleErrors.length > 0 || page.failedRequests.length > 0) {
    lines.push('//');
    lines.push('// The crawl already observed the following on this page. If this test fails');
    lines.push('// on its first run, that is the correct result — these are real defects:');
    for (const error of page.consoleErrors.slice(0, 5)) {
      lines.push(`//   console: ${error.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    for (const request of page.failedRequests.slice(0, 5)) {
      lines.push(`//   request: ${request.status} ${request.url.slice(0, 100)}`);
    }
    lines.push('//');
  }

  lines.push(`test(${literal(testCase.title)}, async ({ page }) => {`);
  lines.push('  const consoleErrors: string[] = [];');
  lines.push('  const failedRequests: string[] = [];');
  lines.push('');
  lines.push("  page.on('console', (message) => {");
  lines.push("    if (message.type() === 'error') consoleErrors.push(message.text());");
  lines.push('  });');
  lines.push("  page.on('pageerror', (error) => {");
  lines.push('    consoleErrors.push(`pageerror: ${error.message}`);');
  lines.push('  });');
  lines.push("  page.on('response', (response) => {");
  lines.push('    if (response.status() >= 400) {');
  lines.push('      failedRequests.push(`${response.status()} ${response.url()}`);');
  lines.push('    }');
  lines.push('  });');
  lines.push('');
  lines.push(`  await page.goto(${literal(path)});`);
  lines.push("  await page.waitForLoadState('networkidle');");
  lines.push('');
  lines.push(`  expect(consoleErrors, ${literal(`console errors on ${path}`)}).toEqual([]);`);
  lines.push(`  expect(failedRequests, ${literal(`failed requests on ${path}`)}).toEqual([]);`);
  lines.push('});');
  lines.push(`// @generated-end ${testCase.id}`);

  return lines.join('\n');
}
