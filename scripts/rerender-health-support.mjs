/**
 * Re-render tests/support/health.ts for an existing project from the built
 * generator, without re-running any LLM stage.
 *
 * The battery is deterministic, so its support file can be refreshed on its
 * own after a detector change. Everything else in the project — the plan, the
 * fixtures, the model-written specs — is left exactly as it was, which is the
 * point: it keeps the before/after comparison honest.
 *
 *   node scripts/rerender-health-support.mjs <projectId>
 */
import path from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

const projectId = process.argv[2];
if (projectId === undefined) {
  console.error('usage: node scripts/rerender-health-support.mjs <projectId>');
  process.exit(1);
}

const { renderHealthSupport } = await import(
  pathToFileURL(path.join(repo, 'packages', 'core', 'dist', 'generator', 'health.js')).href
);

const target = path.join(repo, 'data', 'projects', projectId, 'tests', 'support');
mkdirSync(target, { recursive: true });
const out = path.join(target, 'health.ts');
const body = renderHealthSupport();
writeFileSync(out, body, 'utf8');
console.log(`wrote ${out} (${body.length} bytes)`);
