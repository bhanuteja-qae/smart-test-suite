#!/usr/bin/env node
/**
 * Stage runner. The server shells out to this, one child process per stage, and
 * streams our stdout straight to the dashboard — so this is the one package
 * where console output is required rather than forbidden. Plain lines only:
 * no spinners, no ANSI, one fact per line.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ZodType, ZodTypeDef } from 'zod';

import {
  LlmClient,
  LlmConfig,
  ProjectConfig,
  SiteInventory,
  SiteProfile,
  TestDataSet,
  TestPlan,
  analyseSite,
  configurePrompts,
  crawl,
  generateSpecs,
  generateTestData,
  correctionsForRoute,
  detectEdits,
  expireStale,
  hashPage,
  loadCorrections,
  mergeGenerated,
  parseGenerated,
  pageObjectFileName,
  preserveBlocks,
  routeGroup,
  saveCorrections,
  planTests,
  renderFixtures,
  renderGherkin,
  renderPageObject,
  renderPlaywrightConfig,
  reviewScreenshots,
} from '@sts/core';

const STAGES = ['crawl', 'profile', 'plan', 'data', 'generate', 'test', 'vision'] as const;
type Stage = (typeof STAGES)[number];

const DATA_DIR = process.env.DATA_DIR ?? '/data';

function log(level: string, message: string): void {
  // Single write per line keeps interleaving sane when the parent reads by line.
  process.stdout.write(`[${level}] ${message}\n`);
}

function fail(message: string): never {
  process.stderr.write(`[error] ${message}\n`);
  process.exit(1);
}

/**
 * Read a numeric env var, or `undefined` if unset/blank.
 *
 * Returning `undefined` rather than a fallback matters: it lets the zod schema
 * own the default. `Number(process.env.X ?? 100_000)` duplicates the default in
 * a second place, and the two drift.
 */
function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) fail(`${name} must be a number, got ${JSON.stringify(raw)}`);
  return value;
}

function envInt(name: string): number | undefined {
  const value = envNumber(name);
  if (value !== undefined && !Number.isInteger(value)) fail(`${name} must be a whole number, got ${value}`);
  return value;
}

function projectDir(id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) fail(`invalid project id: ${JSON.stringify(id)}`);
  return path.join(DATA_DIR, 'projects', id);
}

// ZodType<T, _, unknown> rather than ZodSchema<T>: the latter binds T to the
// schema's input type too, making every `.default()` field optional in the result.
async function readJson<T>(file: string, schema: ZodType<T, ZodTypeDef, unknown>, hint: string): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    fail(`missing ${path.basename(file)} — run the ${hint} stage first`);
  }
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    fail(`${path.basename(file)} does not match its schema: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  }
  return parsed.data;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Plain overwrite, no merge: for derived artifacts nobody is expected to hand-edit. */
async function writeText(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

/** Merge-aware write: hand edits outside @generated markers survive. */
async function writeGenerated(
  dir: string,
  relativePath: string,
  incoming: string,
  protectedBlocks?: ReadonlySet<string>,
): Promise<void> {
  const target = path.join(dir, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  const existing = existsSync(target) ? await readFile(target, 'utf8') : null;

  // Blocks a human edited are theirs. Merge protects text outside markers; this
  // protects the corrected assertions inside them.
  const kept =
    existing !== null && protectedBlocks !== undefined && protectedBlocks.size > 0
      ? preserveBlocks(incoming, existing, protectedBlocks)
      : incoming;

  await writeFile(target, mergeGenerated(existing, kept), 'utf8');
  log('info', `wrote ${relativePath}`);
}

function loadProject(id: string): Promise<ProjectConfig> {
  return readJson(path.join(projectDir(id), 'project.json'), ProjectConfig, 'project creation');
}

/**
 * Stages differ in what they need: `plan` is one call wanting maximum judgment,
 * `generate` is one call per test case wanting strict instruction-following, and
 * `profile`/`data`/`heal` are cheap high-volume work. `LLM_MODEL_<STAGE>` lets
 * each pick its own model, falling back to `LLM_MODEL` when unset.
 */
async function makeLlm(stage: Stage): Promise<LlmClient> {
  const apiKey = process.env.LLM_API_KEY;
  if (apiKey === undefined || apiKey === '') {
    fail('LLM_API_KEY is not set — this stage needs an LLM. Set it in .env or the container environment.');
  }
  const override = process.env[`LLM_MODEL_${stage.toUpperCase()}`];
  const model = override !== undefined && override !== '' ? override : process.env.LLM_MODEL;
  if (model === undefined || model === '') {
    fail(`No model configured — set LLM_MODEL, or LLM_MODEL_${stage.toUpperCase()} for this stage.`);
  }
  const parsed = LlmConfig.safeParse({
    baseUrl: process.env.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1',
    apiKey,
    model,
    // Undefined rather than a literal, so the schema default is the single place
    // these numbers live.
    contextBudget: envInt('LLM_CONTEXT_BUDGET'),
    maxOutputTokens: envInt('LLM_MAX_OUTPUT_TOKENS'),
    temperature: envNumber('LLM_TEMPERATURE'),
  });
  if (!parsed.success) fail(`bad LLM config: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  log('info', `${stage}: using model ${model}${override !== undefined && override !== '' ? ' (stage override)' : ''}`);

  const client = new LlmClient(parsed.data);

  // Fail before the work, not after. A mistyped id used to 404 on the first real
  // call — once the crawl was already done and tokens were about to be spent.
  const available = await client.listModels();
  if (available !== null && !available.includes(model)) {
    const suggestions = available.filter((id) => id.startsWith(model.split('-').slice(0, 2).join('-')));
    const shortlist = (suggestions.length > 0 ? suggestions : available).slice(0, 15);
    fail(
      `model "${model}" is not available at ${parsed.data.baseUrl}.\n` +
        `[error] did you mean one of:\n[error]   ${shortlist.join('\n[error]   ')}` +
        (available.length > shortlist.length ? `\n[error]   … and ${available.length - shortlist.length} more` : ''),
    );
  }

  return client;
}

/**
 * Generated specs import '@playwright/test', but they live under DATA_DIR where
 * Node's upward resolution never reaches /app/node_modules. A symlink puts the
 * tool's own dependencies on the project's resolution path.
 */
async function linkNodeModules(dir: string): Promise<void> {
  const target = path.join(dir, 'node_modules');
  if (existsSync(target)) return;
  // .../node_modules/@playwright/test/package.json -> .../node_modules
  // Three levels: strip package.json, then `test`, then the `@playwright` scope.
  const require = createRequire(import.meta.url);
  const playwrightPkg = require.resolve('@playwright/test/package.json');
  const nodeModules = path.dirname(path.dirname(path.dirname(playwrightPkg)));
  try {
    await symlink(nodeModules, target, 'dir');
    log('info', `linked node_modules -> ${nodeModules}`);
  } catch (err) {
    log('warn', `could not link node_modules (${(err as Error).message}); tests may fail to resolve imports`);
  }
}

// ---------------------------------------------------------------- stages

async function stageCrawl(id: string): Promise<void> {
  const project = await loadProject(id);
  const dir = projectDir(id);
  const inventory = await crawl({
    seedUrl: project.targetUrl,
    policy: project.crawl,
    auth: project.auth,
    projectId: id,
    onLog: log,
    screenshotDir: path.join(dir, 'screenshots'),
  });
  await writeJson(path.join(dir, 'inventory.json'), inventory);
  log(
    'info',
    `crawl complete: ${inventory.pages.length} page(s), ${inventory.endpoints.length} endpoint(s), ` +
      `${inventory.stats.pagesSkipped} skipped`,
  );
}

async function stageProfile(id: string): Promise<void> {
  const dir = projectDir(id);
  const inventory = await readJson(path.join(dir, 'inventory.json'), SiteInventory, 'crawl');
  const profile = await analyseSite(inventory, await makeLlm('profile'), log);
  await writeJson(path.join(dir, 'profile.json'), profile);
  log('info', `profile complete: ${profile.siteType}, ${profile.primaryUserJourneys.length} journey(s)`);
}

/**
 * Stage 7 — look at the screenshots.
 *
 * Deliberately outside the main pipeline. It needs a vision-capable model, it
 * costs image tokens, and — most importantly — **it produces nothing that can
 * fail a build**, so gating the run on it would be meaningless. Run it when you
 * want a human-readable read on how the site actually renders.
 *
 * Reads `inventory.json`, writes `visual.json`.
 */
async function stageVision(id: string): Promise<void> {
  const dir = projectDir(id);
  const inventory = await readJson(path.join(dir, 'inventory.json'), SiteInventory, 'crawl');

  const report = await reviewScreenshots(
    inventory,
    await makeLlm('vision'),
    {
      dataDir: DATA_DIR,
      pagesPerBatch: envInt('VISION_PAGES_PER_BATCH') ?? 4,
      maxPages: envInt('VISION_MAX_PAGES'),
      viewport: {
        width: envInt('VISION_VIEWPORT_WIDTH') ?? 1280,
        height: envInt('VISION_VIEWPORT_HEIGHT') ?? 720,
      },
    },
    log,
  );

  await writeJson(path.join(dir, 'visual.json'), report);
  const observations = report.pages.reduce((n, page) => n + page.observations.length, 0);
  const covering = report.pages.filter((page) => page.adPlacement?.verdict === 'covers-content').length;
  log(
    'info',
    `vision complete: ${report.pages.length} page(s), ${observations} observation(s), ` +
      `${report.siteWidePatterns.length} site-wide pattern(s)` +
      (covering > 0 ? `, ${covering} page(s) where advertising covers content` : ''),
  );
  log('info', 'vision: advisory only — nothing in visual.json fails a build');
}

async function stagePlan(id: string): Promise<void> {
  const project = await loadProject(id);
  const dir = projectDir(id);
  const inventory = await readJson(path.join(dir, 'inventory.json'), SiteInventory, 'crawl');
  const profile = await readJson(path.join(dir, 'profile.json'), SiteProfile, 'profile');
  const plan = await planTests(inventory, profile, await makeLlm('plan'), { allowWrites: project.allowWrites }, log);
  await writeJson(path.join(dir, 'plan.json'), plan);

  // Deterministic, no LLM call: a Given/When/Then reading of the same cases,
  // so the plan can be reviewed before `generate` ever spends a model call.
  const features = renderGherkin(plan);
  for (const file of features) {
    await writeText(path.join(dir, file.relativePath), file.content);
  }
  if (features.length > 0) {
    log('info', `plan: wrote ${features.length} Gherkin feature file(s) under features/ — a readable view of the plan`);
  }

  const mutating = plan.cases.filter((c) => c.mutating).length;
  log('info', `plan complete: ${plan.cases.length} case(s), ${mutating} mutating, ${plan.outOfScope.length} out of scope`);
}

async function stageData(id: string): Promise<void> {
  const dir = projectDir(id);
  const inventory = await readJson(path.join(dir, 'inventory.json'), SiteInventory, 'crawl');
  const plan = await readJson(path.join(dir, 'plan.json'), TestPlan, 'plan');
  const data = await generateTestData(inventory, plan, await makeLlm('data'), log);
  await writeJson(path.join(dir, 'testdata.json'), data);
  log('info', `data complete: fixtures for ${data.forms.length} form(s)`);
}

async function stageGenerate(id: string): Promise<void> {
  const project = await loadProject(id);
  const dir = projectDir(id);
  const inventory = await readJson(path.join(dir, 'inventory.json'), SiteInventory, 'crawl');
  const plan = await readJson(path.join(dir, 'plan.json'), TestPlan, 'plan');
  const data = await readJson(path.join(dir, 'testdata.json'), TestDataSet, 'data');
  const profile = await readJson(path.join(dir, 'profile.json'), SiteProfile, 'profile');

  // ---- memory: learn from anything a human changed since the last generation
  const memory = await loadCorrections(dir, id);
  const hashByRoute = new Map(inventory.pages.map((page) => [page.routePattern, hashPage(page)]));
  const expired = expireStale(memory, hashByRoute);
  if (expired > 0) {
    log('warn', `memory: ${expired} correction(s) marked stale — their page changed since they were recorded`);
  }

  // Spec paths are derived the same way generateSpecs derives them, so we can
  // inspect last run's files before overwriting them.
  const routeByPath = new Map<string, string>();
  for (const testCase of plan.cases) {
    if (testCase.category === 'api') continue;
    routeByPath.set(`tests/${routeGroup(testCase.targetPage)}.${testCase.category}.spec.ts`, testCase.targetPage);
  }

  const editedByPath = new Map<string, Set<string>>();
  for (const [file, route] of routeByPath) {
    const target = path.join(dir, file);
    if (!existsSync(target)) continue;
    const onDisk = await readFile(target, 'utf8');
    const { editedBlockIds, recorded } = detectEdits(file, onDisk, memory, {
      route,
      pageHash: hashByRoute.get(route) ?? '',
      caseIdFor: (blockId: string) => blockId,
    });
    if (editedBlockIds.size > 0) editedByPath.set(file, editedBlockIds);
    for (const correction of recorded) {
      log('info', `memory: learned a correction in ${file} (${correction.caseId}) — it will not be regenerated`);
    }
  }

  const specs = await generateSpecs(
    plan,
    inventory,
    data,
    await makeLlm('generate'),
    {
      allowWrites: project.allowWrites,
      // The planner already reasoned about what is dangerous here. Codegen used to
      // never see it, which is how a dialog trap the planner had explicitly
      // excluded still ended up in a generated test.
      riskAreas: profile.riskAreas,
      outOfScope: plan.outOfScope,
      correctionsFor: (route) =>
        correctionsForRoute(memory, route).map((c) => ({ wrong: c.wrong, right: c.right, reason: c.reason })),
    },
    log,
  );

  for (const file of specs) {
    await writeGenerated(dir, file.relativePath, file.content, editedByPath.get(file.relativePath));
  }

  // Record what we generated so the next run can tell our output from a human's.
  // Preserved blocks record the *human* text: it is the new baseline, and storing
  // ours would re-report the same correction on every run.
  for (const file of specs) {
    const finalText = await readFile(path.join(dir, file.relativePath), 'utf8');
    for (const [blockId, lines] of parseGenerated(finalText).blocks) {
      memory.lastGenerated[`${file.relativePath}#${blockId}`] = lines.join('\n');
    }
  }
  await saveCorrections(dir, memory);
  log('info', `memory: ${memory.corrections.filter((c) => c.status === 'active').length} active correction(s) on file`);

  await writeGenerated(dir, 'fixtures/testdata.ts', renderFixtures(data, project.allowWrites));
  await writeGenerated(dir, 'playwright.config.ts', renderPlaywrightConfig(project));
  for (const page of inventory.pages) {
    await writeGenerated(dir, pageObjectFileName(page), renderPageObject(page));
  }

  await linkNodeModules(dir);
  log('info', `generate complete: ${specs.length} spec file(s) + fixtures, config and page objects`);
}

function stageTest(id: string, extra: string[]): Promise<number> {
  const dir = projectDir(id);
  if (!existsSync(path.join(dir, 'playwright.config.ts'))) {
    fail('no playwright.config.ts — run the generate stage first');
  }
  // `@playwright/test` does not list ./cli.js in its exports map, so resolving
  // the subpath directly throws. Locate the package root and join the file.
  const require = createRequire(import.meta.url);
  const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
  log('info', `running playwright in ${dir}`);

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [playwrightCli, 'test', ...extra], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

// ---------------------------------------------------------------- entry

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: false,
    options: {
      project: { type: 'string', short: 'p' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const stage = positionals[0] as Stage | undefined;

  if (values['help'] === true || stage === undefined) {
    process.stdout.write(
      `smart-test-suite\n\nUsage: sts <stage> --project <id>\n\nStages:\n` +
        `  crawl     visit the site and write inventory.json\n` +
        `  profile   ask the LLM what this site is        -> profile.json\n` +
        `  plan      ask the LLM what to test             -> plan.json + features/*.feature\n` +
        `  data      generate form test data              -> testdata.json\n` +
        `  generate  write specs, fixtures, page objects and playwright.config.ts\n` +
        `  test      run the generated suite\n` +
        `  vision    show screenshots to a vision model       -> visual.json\n` +
        `            advisory only; nothing it reports fails a build\n\n` +
        `Env: DATA_DIR, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, LLM_MODEL_<STAGE>,\n` +
        `     LLM_CONTEXT_BUDGET, LLM_MAX_OUTPUT_TOKENS, LLM_TEMPERATURE\n` +
        `     VISION_PAGES_PER_BATCH, VISION_MAX_PAGES, VISION_VIEWPORT_WIDTH/HEIGHT\n`,
    );
    process.exit(stage === undefined && values['help'] !== true ? 1 : 0);
  }

  if (!STAGES.includes(stage)) fail(`unknown stage ${JSON.stringify(stage)} — expected one of ${STAGES.join(', ')}`);

  const id = typeof values['project'] === 'string' ? values['project'] : process.env.STS_PROJECT_ID;
  if (id === undefined || id === '') fail('--project <id> is required');

  // Per-project prompt overrides, dropped into the mounted volume.
  const overrideDir = path.join(projectDir(id), 'prompts');
  configurePrompts({ overrideDir: existsSync(overrideDir) ? overrideDir : null });

  switch (stage) {
    case 'crawl':
      return stageCrawl(id);
    case 'profile':
      return stageProfile(id);
    case 'plan':
      return stagePlan(id);
    case 'data':
      return stageData(id);
    case 'generate':
      return stageGenerate(id);
    case 'vision':
      return stageVision(id);
    case 'test':
      process.exit(await stageTest(id, positionals.slice(1)));
  }
}

main().catch((err: unknown) => {
  fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
});
