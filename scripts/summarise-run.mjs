#!/usr/bin/env node
/**
 * Read a project's artifacts and print what actually happened, scored against
 * the demoqa benchmark in `docs/demoqa-benchmark.md`.
 *
 * Exists so that "how did the run go" is one command rather than a request to
 * paste four log files. Everything it prints is read from artifacts on disk —
 * it does not re-run anything, does not call a model, and never touches the
 * network.
 *
 *   node scripts/summarise-run.mjs --project <id> [--data ./data]
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    data: { type: 'string', default: './data' },
  },
});

if (values.project === undefined) {
  console.error('usage: node scripts/summarise-run.mjs --project <id> [--data ./data]');
  process.exit(1);
}

const dir = path.resolve(values.data, 'projects', values.project);
if (!existsSync(dir)) {
  console.error(`no such project directory: ${dir}`);
  process.exit(1);
}

const read = (name) => {
  const file = path.join(dir, name);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`! ${name} is present but unreadable: ${error.message}`);
    return null;
  }
};

const inventory = read('inventory.json');
const profile = read('profile.json');
const plan = read('plan.json');
const visual = read('visual.json');
const results = read(path.join('reports', 'results.json'));

const line = (label, value) => console.log(`  ${String(label).padEnd(46)} ${value}`);
const heading = (text) => console.log(`\n${text}\n${'─'.repeat(text.length)}`);

console.log(`\nSmart Test Suite — run summary for "${values.project}"`);
console.log(`artifacts: ${dir}`);

/* ------------------------------------------------------------------ crawl */
if (inventory === null) {
  console.log('\nNo inventory.json — the crawl has not run.');
} else {
  heading('Crawl');
  const routes = new Set(inventory.pages.map((p) => p.routePattern));
  line('pages / distinct routes', `${inventory.pages.length} / ${routes.size}`);

  const withShots = inventory.pages.filter((p) => p.screenshotPath !== null).length;
  line('screenshots recorded', `${withShots}${withShots === 0 ? '  ← vision stage has nothing to read' : ''}`);

  // The single most important switch. Everything the tool gets wrong about
  // post-interaction state traces back to this being off.
  const interactions = inventory.pages.reduce((n, p) => n + p.interactions.length, 0);
  const observedEdges = inventory.transitions.filter((t) => t.observed).length;
  line(
    'interactions observed',
    interactions === 0
      ? '0  ← observeInteractions was OFF; every behaviour claim is inferred'
      : `${interactions}`,
  );
  line('transitions observed / inferred', `${observedEdges} / ${inventory.transitions.length - observedEdges}`);

  // First-party split: the number that decides whether the API stage does
  // anything useful or writes tests against somebody's ad network.
  const origin = (() => {
    try {
      return new URL(inventory.seedUrl).origin;
    } catch {
      return '';
    }
  })();
  const sameHost = (url) => {
    try {
      const a = new URL(url).hostname.split('.').slice(-2).join('.');
      const b = new URL(origin).hostname.split('.').slice(-2).join('.');
      return a === b;
    } catch {
      return false;
    }
  };
  const first = inventory.endpoints.filter((e) => e.source === 'openapi' || sameHost(e.sampleUrl));
  line('endpoints first-party / total', `${first.length} / ${inventory.endpoints.length}`);
  if (first.length > 0) line('  kept', first.map((e) => `${e.method} ${e.urlPattern}`).join(', ').slice(0, 90));

  const auth = inventory.authFlows ?? [];
  line('auth flows detected', auth.length === 0 ? '0' : auth.map((f) => `${f.kind}@${f.routePattern}`).join(', '));

  // Console noise, split the way the battery splits it.
  let sameOrigin = 0;
  let thirdParty = 0;
  for (const page of inventory.pages) {
    for (const e of page.consoleErrors) (e.includes(origin) ? sameOrigin++ : thirdParty++);
    for (const r of page.failedRequests) (sameHost(r.url) ? sameOrigin++ : thirdParty++);
  }
  line('console/request failures own / third-party', `${sameOrigin} / ${thirdParty}`);
  console.log(
    sameOrigin === 0
      ? '  → criterion 1 on track: nothing here is the site\'s own fault'
      : `  → ${sameOrigin} same-origin failure(s) — the battery WILL fail on these, and should`,
  );
}

/* ------------------------------------------------------------------- plan */
if (plan !== null) {
  heading('Plan');
  line('cases / out of scope', `${plan.cases.length} / ${plan.outOfScope.length}`);

  const tiers = {};
  const categories = {};
  for (const c of plan.cases) {
    tiers[c.oracleTier ?? 'unset'] = (tiers[c.oracleTier ?? 'unset'] ?? 0) + 1;
    categories[c.category] = (categories[c.category] ?? 0) + 1;
  }
  line('oracle tiers', Object.entries(tiers).map(([k, v]) => `${k}:${v}`).join('  ') || '—');
  line('categories', Object.entries(categories).map(([k, v]) => `${k}:${v}`).join('  ') || '—');

  // The tier mix is the readout on whether the planner took the new rules.
  if ((tiers.derived ?? 0) === 0) {
    console.log('  → no derived-oracle cases: the planner ignored the round-trip/invariant table');
  }
  if ((tiers.judgement ?? 0) > 0) {
    console.log('  → judgement cases survived into the plan; they should have been demoted');
  }
  if ((categories.smoke ?? 0) + (categories.console ?? 0) > 0) {
    console.log('  → smoke/console cases were planned; the battery already covers those');
  }
  const noOracle = plan.cases.filter((c) => (c.oracle ?? '').trim() === '').length;
  if (noOracle > 0) line('cases with no stated oracle', `${noOracle}  ← prompt 02 was not followed`);
}

if (profile !== null) {
  heading('Profile');
  line('site type / domain', `${profile.siteType} / ${profile.domain}`);
  line('journeys / critical pages', `${profile.primaryUserJourneys.length} / ${profile.criticalPages.length}`);
}

/* ---------------------------------------------------------------- results */
if (results !== null) {
  heading('Test results');
  const flat = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        for (const r of t.results ?? []) {
          flat.push({
            title: spec.title,
            file: suite.file ?? '',
            status: r.status,
            errors: (r.errors ?? []).map((e) => e.message ?? '').join('\n'),
            annotations: [...(t.annotations ?? []), ...(r.annotations ?? [])],
          });
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of results.suites ?? []) walk(suite);

  const passed = flat.filter((t) => t.status === 'passed').length;
  line('tests passed / total', `${passed} / ${flat.length}`);

  // Which oracles actually fired. This is the run's real payload: a count of
  // failures says nothing, a breakdown by oracle says what the site is doing.
  const ORACLES = [
    'uncaught JavaScript errors',
    'console errors',
    'failed requests',
    'error responses',
    'mixed content',
    'navigation status',
    'broken images',
    'leaked template placeholders',
    'duplicate DOM ids',
    'document encoding',
    'content covered by a third-party frame',
    'text rendered behind other text',
  ];
  const failures = flat.filter((t) => t.status !== 'passed');
  console.log('\n  oracle firings:');
  let anyFired = false;
  for (const oracle of ORACLES) {
    const hits = failures.filter((t) => t.errors.includes(oracle));
    if (hits.length === 0) continue;
    anyFired = true;
    const expanded = hits.filter((t) => t.errors.includes('(expanded)')).length;
    console.log(
      `    ${String(hits.length).padStart(3)}x  ${oracle}${expanded > 0 ? `  (${expanded} only when expanded)` : ''}`,
    );
  }
  if (!anyFired) console.log('    none — every layout and health oracle stayed silent');

  // Failures that are not one of ours are model-written tests, and they are a
  // different conversation: those may simply be wrong.
  const otherFailures = failures.filter((t) => !ORACLES.some((o) => t.errors.includes(o)));
  if (otherFailures.length > 0) {
    console.log(`\n  ${otherFailures.length} failure(s) in model-written tests (review individually):`);
    for (const t of otherFailures.slice(0, 8)) {
      console.log(`    ${t.title.slice(0, 70)}`);
      console.log(`      ${t.errors.split('\n')[0]?.slice(0, 100) ?? ''}`);
    }
  }

  const noteTypes = {};
  for (const t of flat) for (const a of t.annotations) noteTypes[a.type] = (noteTypes[a.type] ?? 0) + 1;
  if (Object.keys(noteTypes).length > 0) {
    console.log(`\n  annotations (reported, never failed): ${Object.entries(noteTypes).map(([k, v]) => `${k}:${v}`).join('  ')}`);
  }
} else {
  console.log('\nNo reports/results.json — the test stage has not run.');
}

/* ----------------------------------------------------------------- vision */
if (visual !== null) {
  heading('Visual review (advisory)');
  const obs = visual.pages.flatMap((p) => p.observations);
  const by = (tier) => obs.filter((o) => o.evidence === tier).length;
  line('pages reviewed / observations', `${visual.pages.length} / ${obs.length}`);
  line('evidence', `measured:${by('measured')}  observed:${by('observed')}  judgement:${by('judgement')}`);
  if (by('measured') === 0 && obs.length > 0) {
    console.log('  → nothing labelled "measured": the crawl facts are not reaching the model');
  }
  const verdicts = {};
  for (const p of visual.pages) if (p.adPlacement) verdicts[p.adPlacement.verdict] = (verdicts[p.adPlacement.verdict] ?? 0) + 1;
  if (Object.keys(verdicts).length > 0) {
    line('ad placement verdicts', Object.entries(verdicts).map(([k, v]) => `${k}:${v}`).join('  '));
  }
  if (visual.siteWidePatterns.length > 0) {
    console.log('\n  site-wide patterns:');
    for (const p of visual.siteWidePatterns.slice(0, 5)) console.log(`    • ${p.slice(0, 110)}`);
  }
}

console.log('\nSend this output back for analysis against docs/demoqa-benchmark.md.\n');
