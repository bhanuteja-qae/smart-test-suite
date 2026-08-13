#!/usr/bin/env node
/**
 * End-to-end check on the Tier-A battery in `core/generator/health.ts`.
 *
 * Renders the battery against two local fixture pages, runs the result under a
 * real browser, and asserts on what fired:
 *
 *   - `clean.html` must produce **zero** findings. This is the important half.
 *     A generator that reports defects on a healthy page is worse than one that
 *     reports nothing, because its output stops being read.
 *   - `dirty.html` must trip **every** oracle it seeds a specimen for. A check
 *     that has never been observed to fire is a check nobody should rely on.
 *
 * Nothing here talks to the network or to a model, so it runs in CI and costs
 * nothing. Requires the workspace to be built (`pnpm build`) and Playwright's
 * chromium to be installed.
 *
 *   node scripts/verify-health-battery.mjs
 */
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const fixtures = path.join(repo, 'fixtures', 'oracle-selftest');

const { renderHealthBlock, renderHealthSupport, HEALTH_IMPORT } = await import(
  path.join(repo, 'packages', 'core', 'dist', 'generator', 'health.js')
);

/** Oracles the dirty fixture seeds a specimen for. Each must be seen to fail. */
const MUST_FIRE = [
  'uncaught JavaScript errors',
  'console errors',
  'error responses',
  'broken images',
  'leaked template placeholders',
  'duplicate DOM ids',
  'document encoding',
];

const MIME = { '.html': 'text/html', '.png': 'image/png' };

/** Serve the fixture directory, 404ing anything absent — the dirty page needs that. */
function serve() {
  const server = createServer((req, res) => {
    const name = path.basename(new URL(req.url, 'http://x').pathname);
    const file = path.join(fixtures, name);
    let body;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    // Served verbatim: dirty.html declares iso-8859-1 in a meta tag and the
    // encoding check must see that, not a header we helpfully corrected.
    res.writeHead(200, { 'content-type': MIME[path.extname(name)] ?? 'application/octet-stream' });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function pageNode(url, route) {
  return {
    url,
    routePattern: route,
    title: route,
    statusCode: 200,
    depth: 0,
    discoveredVia: 'seed',
    headings: [],
    sections: [],
    state: null,
    interactions: [],
    landmarks: [],
    forms: [],
    interactive: [],
    outboundLinks: [],
    consoleErrors: [],
    failedRequests: [],
    webVitals: null,
    screenshotPath: null,
  };
}

function testCase(id, title) {
  return {
    id,
    title,
    category: 'console',
    priority: 'high',
    targetPage: '/',
    steps: [],
    assertions: [],
    dataRefs: [],
    mutating: false,
    rationale: '',
  };
}

const { server, port } = await serve();
const origin = `http://127.0.0.1:${port}`;
const workdir = mkdtempSync(path.join(tmpdir(), 'sts-battery-'));

let failed = false;
try {
  mkdirSync(path.join(workdir, 'tests', 'support'), { recursive: true });
  // The support module is part of what is under test: if its plumbing is wrong,
  // every generated spec in every project is wrong the same way.
  writeFileSync(path.join(workdir, 'tests', 'support', 'health.ts'), renderHealthSupport());
  writeFileSync(
    path.join(workdir, 'tests', 'battery.spec.ts'),
    [
      "import { test } from '@playwright/test';",
      HEALTH_IMPORT,
      renderHealthBlock(testCase('clean', 'CLEAN'), pageNode(`${origin}/clean.html`, '/clean.html')),
      renderHealthBlock(testCase('dirty', 'DIRTY'), pageNode(`${origin}/dirty.html`, '/dirty.html')),
    ].join('\n\n'),
  );
  writeFileSync(
    path.join(workdir, 'playwright.config.ts'),
    `import { defineConfig } from '@playwright/test';\n` +
      `export default defineConfig({ testDir: './tests', timeout: 60000, workers: 1,\n` +
      `  use: { baseURL: ${JSON.stringify(origin)}, headless: true },\n` +
      `  reporter: [['json', { outputFile: 'result.json' }]] });\n`,
  );

  // Compile before running. Playwright's loader transpiles without type-checking,
  // so a generated project can execute happily and still be uncompilable in the
  // user's editor — which is where they will actually meet it. Same strictness
  // the workspace itself uses, plus noUnusedLocals, because a stray import in
  // generated code is a defect in the generator.
  writeFileSync(
    path.join(workdir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noUncheckedIndexedAccess: true,
          noUnusedLocals: true,
          noEmit: true,
          lib: ['ES2022', 'DOM'],
          skipLibCheck: true,
        },
        include: ['tests/**/*.ts'],
      },
      null,
      2,
    ),
  );

  // Playwright resolves its own deps from the runner's location, so borrow the
  // CLI package's node_modules rather than installing a second copy.
  const require = createRequire(path.join(repo, 'packages', 'cli', 'package.json'));
  const pwPackage = require.resolve('@playwright/test/package.json');
  const pwDir = path.dirname(pwPackage);
  // Three levels up from the package dir lands on node_modules; two lands on the
  // @playwright scope dir and silently breaks every import.
  const nodeModules = path.dirname(path.dirname(pwDir));
  spawnSync('ln', ['-sfn', nodeModules, path.join(workdir, 'node_modules')]);

  const tsc = spawnSync(
    process.execPath,
    [path.join(repo, 'node_modules', '.bin', '..', 'typescript', 'bin', 'tsc'), '-p', workdir],
    { encoding: 'utf8' },
  );
  if (tsc.status === 0) {
    console.log('ok  generated code type-checks under the strict config');
  } else {
    failed = true;
    console.error('DOES NOT COMPILE — generated code failed type-checking:');
    console.error((tsc.stdout ?? '').replace(/^/gm, '    '));
  }

  // Async spawn, not spawnSync. The fixture server runs on this process's event
  // loop, and spawnSync blocks it — the browser would sit waiting for a response
  // that cannot be sent until the browser exits. That deadlock cost an afternoon.
  const run = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(pwDir, 'cli.js'), 'test'], {
      cwd: workdir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', () => resolve({ stdout, stderr }));
  });

  let report;
  try {
    report = JSON.parse(readFileSync(path.join(workdir, 'result.json'), 'utf8'));
  } catch {
    console.error('battery: playwright produced no report');
    console.error(run.stdout ?? '', run.stderr ?? '');
    process.exit(1);
  }

  /** Flatten the reporter's suite tree into [title, status, errorText]. */
  const results = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          results.push({
            title: spec.title,
            status: r.status,
            errors: (r.errors ?? []).map((e) => e.message ?? '').join('\n'),
          });
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);

  const clean = results.filter((r) => r.title.startsWith('CLEAN'));
  const dirty = results.filter((r) => r.title.startsWith('DIRTY'));

  if (clean.length === 0 || dirty.length === 0) {
    console.error(`battery: expected results for both fixtures, got ${results.length}`);
    process.exit(1);
  }

  // Half one: no false positives. This is the half that matters most.
  for (const result of clean) {
    if (result.status !== 'passed') {
      failed = true;
      console.error(`FALSE POSITIVE — "${result.title}" failed on the clean fixture:`);
      console.error(result.errors.replace(/^/gm, '    '));
    }
  }
  if (!failed) console.log(`ok  clean fixture produced no findings (${clean.length} test(s))`);

  // Half two: every seeded defect was actually caught.
  const dirtyText = dirty.map((r) => r.errors).join('\n');
  for (const oracle of MUST_FIRE) {
    if (dirtyText.includes(oracle)) {
      console.log(`ok  "${oracle}" fired on the seeded defect`);
    } else {
      failed = true;
      console.error(`MISSED — "${oracle}" did not fire, though dirty.html seeds a specimen for it`);
    }
  }
} finally {
  server.close();
  rmSync(workdir, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
