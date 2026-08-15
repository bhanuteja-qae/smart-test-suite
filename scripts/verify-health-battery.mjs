#!/usr/bin/env node
/**
 * End-to-end check on the Tier-A battery in `core/generator/health.ts`.
 *
 * Renders the battery against four local fixture pages, runs the result under
 * a real browser, and asserts on what fired:
 *
 *   - `clean.html` must produce **zero** findings. This is the important half.
 *     A generator that reports defects on a healthy page is worse than one that
 *     reports nothing, because its output stops being read.
 *   - `dirty.html` must trip **every** oracle it seeds a specimen for. A check
 *     that has never been observed to fire is a check nobody should rely on.
 *   - `occluded.html` must catch a cross-origin frame covering a link, and
 *     report (not assert) the softer overlap/overflow/clipped-text findings.
 *   - `expanding.html` must stay clean while its menu is shut and catch a
 *     text collision that only exists once it's open.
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
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const fixtures = path.join(repo, 'fixtures', 'oracle-selftest');

// pathToFileURL, not the bare path: on Windows an absolute path starts with a
// drive letter, which the ESM loader reads as an unsupported "c:" URL scheme.
const { renderHealthBlock, renderHealthSupport, HEALTH_IMPORT, disclosureControls } = await import(
  pathToFileURL(path.join(repo, 'packages', 'core', 'dist', 'generator', 'health.js')).href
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

/** The occluded fixture seeds exactly one assertable failure. */
const OCCLUSION_MUST_FIRE = ['content covered by a third-party frame'];

/**
 * Annotations the occluded fixture must produce. These are reported rather than
 * asserted — a sticky header over mid-scroll content is usually a decision, not
 * a defect — but the detection still has to work, so the self-test checks that
 * each one was *seen*.
 */
const OCCLUSION_MUST_ANNOTATE = ['viewport-overflow', 'clipped-text'];

/**
 * The expanding fixture is the interesting one. Its accordion is clean while
 * shut and collides with its own submenu the moment it opens, so it proves the
 * expanded pass finds something the initial pass structurally cannot.
 */
const EXPANDING_CLEAN_WHEN_SHUT = '— markup and layout';
const EXPANDING_BROKEN_WHEN_OPEN = 'text rendered behind other text';

const MIME = { '.html': 'text/html', '.png': 'image/png' };

/** Set by the pre-flight safety checks, folded into the run's exit status. */
let failedEarly = false;

/**
 * Serve the fixture directory, 404ing anything absent — the dirty page needs that.
 *
 * Two of these run. occluded.html takes the second server's origin as a query
 * parameter and points its banner iframe there — a different port is a different
 * origin, which is exactly the signal the occlusion check keys on. Serving the
 * banner same-origin would exercise nothing.
 */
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

function pageNode(url, route, interactive = []) {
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
    interactive,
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

// The ad server first: the page server needs its origin to rewrite the fixture.
/* ------------------------------------------------------------- safety first */
/*
 * The expanded-layout pass clicks things on a live site, and it is not behind
 * the allowWrites gate — it is nominally a read-only measurement. So what it is
 * willing to click is a safety property, not a quality one, and it gets checked
 * before anything else. This regressed once already: a first attempt selected
 * any single-match non-link control by name, which on demoqa picked "Submit".
 */
{
  const control = (expression) => ({ strategy: 'text', expression, priority: 5, matchCount: 1, frame: null });
  const asPage = (expressions) => ({ interactions: [], interactive: expressions.map(control) });

  const mustRefuse = [
    "getByRole('button', { name: 'Submit' })",
    "getByRole('button', { name: 'Delete' })",
    "getByText('Log out')",
    "getByRole('button', { name: 'Place order' })",
    "getByRole('link', { name: 'Elements' })",
  ];
  const mustAllow = ["getByText('Book Store Application')", "getByRole('button', { name: 'Add' })"];

  const chosen = disclosureControls(asPage([...mustRefuse, ...mustAllow]));
  const leaked = mustRefuse.filter((expression) =>
    chosen.some((name) => expression.includes(`'${name}'`)),
  );
  if (leaked.length === 0) {
    console.log(`ok  the expanded pass refuses to click submit, destructive and navigating controls`);
  } else {
    failedEarly = true;
    console.error(`UNSAFE — the expanded pass would click: ${leaked.join(', ')}`);
  }
  const missed = mustAllow.filter((expression) => !chosen.some((name) => expression.includes(`'${name}'`)));
  if (missed.length === 0) {
    console.log('ok  it still selects plain-div accordion headers, which most of the web uses');
  } else {
    failedEarly = true;
    console.error(`TOO STRICT — the expanded pass would skip: ${missed.join(', ')}`);
  }
}

const { server: adServer, port: adPort } = await serve();
const adOrigin = `http://127.0.0.1:${adPort}`;
const { server, port } = await serve();
const origin = `http://127.0.0.1:${port}`;
const workdir = mkdtempSync(path.join(tmpdir(), 'sts-battery-'));

let failed = failedEarly;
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
      renderHealthBlock(testCase('occluded', 'OCCLUDED'), pageNode(`${origin}/occluded.html?ad=${adOrigin}`, '/occluded.html')),
      // No aria-expanded on this fixture, deliberately: demoqa's sidebar is
      // plain divs with click handlers, and so is most of the web. The controls
      // reach the check the way they would on a real site — as accessible names
      // carried over from the crawl.
      renderHealthBlock(
        testCase('expanding', 'EXPANDING'),
        pageNode(`${origin}/expanding.html`, '/expanding.html', [
          { strategy: 'text', expression: "getByText('Book Store Application')", priority: 5, matchCount: 1, frame: null },
          { strategy: 'text', expression: "getByText('Widgets')", priority: 5, matchCount: 1, frame: null },
        ]),
      ),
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

  // Resolve tsc the same way pwDir was resolved above where possible, but fall
  // back to this image's own baked-in copy first. On Windows, `pnpm install`
  // run under Git Bash writes `node_modules/typescript` as an absolute
  // `/c/Users/...` symlink target rather than a relative one; that resolves
  // fine on the host but is meaningless once the repo is bind-mounted into a
  // container, because `/c/...` is not a path that exists in there. The image
  // built its own node_modules with a real `pnpm install` inside Linux, so its
  // copy is never subject to that failure mode.
  const dockerTsc = '/app/node_modules/typescript/bin/tsc';
  const hostTsc = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
  const tscBin = existsSync(dockerTsc) ? dockerTsc : hostTsc;

  const tsc = spawnSync(process.execPath, [tscBin, '-p', workdir], { encoding: 'utf8' });
  if (tsc.status === 0) {
    console.log('ok  generated code type-checks under the strict config');
  } else if ((tsc.stdout ?? '').trim() === '') {
    // tsc itself never ran far enough to report a diagnostic — a broken
    // resolution, a missing binary, a crash. Blaming the generated code for
    // this teaches people to ignore a check that fails blank.
    failed = true;
    console.error(`ENVIRONMENT ERROR — could not run tsc at ${tscBin}, not a compile failure:`);
    console.error((tsc.stderr ?? '(no output on stdout or stderr)').replace(/^/gm, '    '));
  } else {
    failed = true;
    console.error('DOES NOT COMPILE — generated code failed type-checking:');
    console.error(tsc.stdout.replace(/^/gm, '    '));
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
            // Annotations carry the reported-not-asserted findings: third-party
            // noise, overlaps, clipped text. The reporter puts them on the test
            // or the result depending on version, so read both.
            annotations: [...(t.annotations ?? []), ...(r.annotations ?? [])].map(
              (a) => `${a.type}: ${a.description ?? ''}`,
            ),
          });
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);

  const clean = results.filter((r) => r.title.startsWith('CLEAN'));
  const dirty = results.filter((r) => r.title.startsWith('DIRTY'));
  const occluded = results.filter((r) => r.title.startsWith('OCCLUDED'));
  const expanding = results.filter((r) => r.title.startsWith('EXPANDING'));

  if (clean.length === 0 || dirty.length === 0 || occluded.length === 0 || expanding.length === 0) {
    console.error(`battery: expected results for all four fixtures, got ${results.length}`);
    process.exit(1);
  }

  // Half one: no false positives. This is the half that matters most. Tracked
  // on its own flag, not the shared `failed`, so an unrelated earlier failure
  // (the compile check, the pre-flight safety check) can never suppress this
  // line — the reader needs to know this specific fact regardless of what
  // else in the run is broken.
  let cleanFailed = false;
  for (const result of clean) {
    if (result.status !== 'passed') {
      failed = true;
      cleanFailed = true;
      console.error(`FALSE POSITIVE — "${result.title}" failed on the clean fixture:`);
      console.error(result.errors.replace(/^/gm, '    '));
    }
  }
  if (!cleanFailed) console.log(`ok  clean fixture produced no findings (${clean.length} test(s))`);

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
  // Half three: an advertisement covering a link is caught, and the
  // reported-not-asserted findings are still detected.
  const occludedText = occluded.map((r) => r.errors).join('\n');
  for (const oracle of OCCLUSION_MUST_FIRE) {
    if (occludedText.includes(oracle)) {
      console.log(`ok  "${oracle}" fired on the seeded occlusion`);
    } else {
      failed = true;
      console.error(`MISSED — "${oracle}" did not fire, though occluded.html seeds an ad over a link`);
    }
  }
  const occludedNotes = occluded.flatMap((r) => r.annotations).join('\n');
  for (const note of OCCLUSION_MUST_ANNOTATE) {
    if (occludedNotes.includes(note)) {
      console.log(`ok  "${note}" was reported (not asserted, by design)`);
    } else {
      failed = true;
      console.error(`MISSED — "${note}" was never reported on the occluded fixture`);
    }
  }
  // Half four: the defect that only exists once a menu is open.
  const shut = expanding.find((r) => r.title.includes(EXPANDING_CLEAN_WHEN_SHUT));
  const opened = expanding.find((r) => r.title.includes('layout when menus are open'));

  if (shut === undefined || opened === undefined) {
    failed = true;
    console.error(`MISSED — expected both a closed-state and an open-state layout test, got ${expanding.map((r) => r.title).join(', ')}`);
  } else {
    // This pair is the whole argument for the expanded pass. If the closed
    // state also failed, the fixture is not isolating what it claims to.
    if (shut.status === 'passed') {
      console.log('ok  the collapsed menu measures clean — the defect is genuinely invisible at rest');
    } else {
      failed = true;
      console.error('FIXTURE WRONG — the closed state already fails, so this proves nothing about expanding:');
      console.error(shut.errors.replace(/^/gm, '    '));
    }

    if (opened.errors.includes(EXPANDING_BROKEN_WHEN_OPEN)) {
      console.log('ok  opening the menu surfaces text rendered behind other text');
      // Attribution matters as much as detection: a report that cannot say
      // which control caused the collision leaves the reader no better off.
      const blamesLongLabel = opened.errors.includes('after opening Book Store Application');
      const blamesShortLabel = opened.errors.includes('after opening Widgets');
      if (blamesLongLabel) {
        console.log('ok  the finding names the control that caused it');
      } else {
        failed = true;
        console.error('MISSED — the finding does not name which control was opened');
      }
      if (blamesShortLabel) {
        failed = true;
        console.error('FALSE POSITIVE — opening the short label, which fits its box, also reported a collision');
      } else {
        console.log('ok  opening the label that fits its container reported nothing');
      }
    } else {
      failed = true;
      console.error(`MISSED — "${EXPANDING_BROKEN_WHEN_OPEN}" did not fire after the menu was opened`);
      console.error((opened.errors || '(no errors reported)').replace(/^/gm, '    '));
    }
  }
} finally {
  server.close();
  adServer.close();
  rmSync(workdir, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
