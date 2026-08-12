import type { DataRow, TestDataSet } from '../types/plan.js';

/**
 * Emits `fixtures/testdata.ts` for a generated project.
 *
 * The shape is a contract, baked into prompts 04 and 05: every generated spec
 * does
 *
 * ```ts
 * import { expect } from '@playwright/test';
 * import { test, testdata } from '../fixtures/testdata.js';
 * ```
 *
 * so this module must export **both** an extended `test` carrying an
 * `allowWrites: boolean` fixture and a `testdata` object whose rows are reached
 * as `testdata.<formKey>.<valid|invalid|edge>[i].values.<field>`.
 *
 * The data literal is emitted `as const`, which is what makes those deep paths
 * type-check under `strict` + `noUncheckedIndexedAccess`: array indices resolve
 * to tuple members and `values` to literal properties, so nothing is `any` and
 * nothing is possibly-`undefined`.
 */

/** Marker id used to delimit the generated region of the fixtures file. */
export const FIXTURES_BLOCK_ID = 'fixtures';

/** Env vars that can flip `allowWrites` at run time without regenerating. */
const ALLOW_WRITES_ENV = ['STS_ALLOW_WRITES', 'ALLOW_WRITES'] as const;

/** Cap on the number of dotted fixture paths handed to the codegen prompts. */
const MAX_FIXTURE_KEYS = 500;

const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'await',
]);

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * `contact-form` -> `contactForm`, `implicit-form-0` -> `implicitForm0`.
 *
 * Crawled form ids come straight from the DOM and are frequently not valid
 * JavaScript identifiers, but fixtures are addressed with dotted paths, so every
 * id is folded into one.
 */
export function fixtureKey(formId: string): string {
  const parts = formId
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])/));

  if (parts.length === 0) return 'form';
  const head = (parts[0] ?? '').toLowerCase();
  const tail = parts.slice(1).map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
  const joined = `${head}${tail.join('')}`;
  const safe = IDENTIFIER.test(joined) ? joined : `form${joined.replace(/[^A-Za-z0-9]/g, '')}`;
  return RESERVED.has(safe) ? `${safe}Form` : safe;
}

/** `formId` -> fixture key, with collisions disambiguated deterministically. */
export function fixtureKeyMap(data: TestDataSet): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  for (const form of data.forms) {
    const base = fixtureKey(form.formId);
    let key = base;
    for (let n = 2; used.has(key); n += 1) key = `${base}${n}`;
    used.add(key);
    map.set(form.formId, key);
  }
  return map;
}

/**
 * Every dotted path a spec may legally reference, e.g.
 * `contactForm.invalid[1].values.email`. This is the `fixtureKeys` list handed to
 * prompts 04 and 05 — a key that is not in it does not exist.
 */
export function fixtureKeysFor(data: TestDataSet, limit: number = MAX_FIXTURE_KEYS): string[] {
  const keys = fixtureKeyMap(data);
  const out: string[] = [];

  for (const form of data.forms) {
    const key = keys.get(form.formId);
    if (key === undefined) continue;
    for (const bucket of ['valid', 'invalid', 'edge'] as const) {
      form[bucket].forEach((row: DataRow, index: number) => {
        const path = `${key}.${bucket}[${index}]`;
        if (out.length < limit) out.push(path);
        for (const field of Object.keys(row.values)) {
          if (out.length >= limit) return;
          out.push(`${path}.values${memberAccess(field)}`);
        }
      });
    }
  }
  return out;
}

/**
 * Rewrite a plan `dataRefs` entry onto the key the fixtures file actually
 * exports. Prompt 02 names forms by their raw crawled id (`contact-form`), which
 * is not what the generated object is keyed by. Returns `null` when the ref
 * cannot be resolved to a known form.
 */
export function rewriteDataRef(ref: string, data: TestDataSet): string | null {
  const keys = fixtureKeyMap(data);
  const head = ref.split(/[.[]/, 1)[0] ?? '';
  const tail = ref.slice(head.length);

  const exact = keys.get(head);
  if (exact !== undefined) return `${exact}${tail}`;

  const normalised = head.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [formId, key] of keys) {
    if (formId.toLowerCase().replace(/[^a-z0-9]/g, '') === normalised) return `${key}${tail}`;
    if (key.toLowerCase() === normalised) return `${key}${tail}`;
  }
  return null;
}

/**
 * Render `fixtures/testdata.ts`.
 *
 * `allowWrites` is baked in as the default value of the fixture; it is declared
 * as a Playwright *option* fixture, so `playwright.config.ts` (or either of the
 * `STS_ALLOW_WRITES` / `ALLOW_WRITES` env vars) can still override it per run.
 */
export function renderFixtures(data: TestDataSet, allowWrites: boolean): string {
  const keys = fixtureKeyMap(data);
  const lines: string[] = [];

  lines.push('// Generated by smart-test-suite. Regenerated by `sts generate`.');
  lines.push(`// Source: test data for project ${JSON.stringify(data.projectId)}, generated ${data.generatedAt}.`);
  lines.push('// Anything you write OUTSIDE the @generated markers below is preserved.');
  lines.push("import { test as base } from '@playwright/test';");
  lines.push('');
  lines.push("export { expect } from '@playwright/test';");
  lines.push('');
  lines.push(`// @generated-start ${FIXTURES_BLOCK_ID}`);
  lines.push('/** Fixtures every generated spec can destructure. */');
  lines.push('export interface TestOptions {');
  lines.push('  /**');
  lines.push('   * False by default: mutating specs open with');
  lines.push("   * `test.skip(!allowWrites, '...')` so a generated suite never writes to a");
  lines.push('   * target site unless the project explicitly opted in.');
  lines.push('   */');
  lines.push('  allowWrites: boolean;');
  lines.push('}');
  lines.push('');
  lines.push(`const ALLOW_WRITES_DEFAULT = ${allowWrites ? 'true' : 'false'};`);
  lines.push('');
  lines.push('function envAllowWrites(): boolean | null {');
  lines.push(`  for (const name of [${ALLOW_WRITES_ENV.map((n) => `'${n}'`).join(', ')}]) {`);
  lines.push('    const raw = process.env[name];');
  lines.push("    if (raw === undefined || raw.trim() === '') continue;");
  lines.push("    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());");
  lines.push('  }');
  lines.push('  return null;');
  lines.push('}');
  lines.push('');
  lines.push('/** The `test` every generated spec imports: Playwright plus `allowWrites`. */');
  lines.push('export const test = base.extend<TestOptions>({');
  lines.push('  allowWrites: [envAllowWrites() ?? ALLOW_WRITES_DEFAULT, { option: true }],');
  lines.push('});');
  lines.push('');
  lines.push('/**');
  lines.push(' * Test data, addressed as `testdata.<form>.<valid|invalid|edge>[i].values.<field>`.');
  lines.push(' * `as const` keeps every path precisely typed under `noUncheckedIndexedAccess`.');
  lines.push(' */');
  lines.push(`export const testdata = ${renderDataObject(data, keys)} as const;`);
  lines.push('');
  lines.push('export type TestData = typeof testdata;');
  lines.push(`// @generated-end ${FIXTURES_BLOCK_ID}`);
  lines.push('');

  return lines.join('\n');
}

function renderDataObject(data: TestDataSet, keys: Map<string, string>): string {
  if (data.forms.length === 0) return '{}';

  const out: string[] = ['{'];
  for (const form of data.forms) {
    const key = keys.get(form.formId);
    if (key === undefined) continue;
    out.push(`  ${propertyName(key)}: {`);
    out.push(`    formId: ${literal(form.formId)},`);
    out.push(`    routePattern: ${literal(form.routePattern)},`);
    for (const bucket of ['valid', 'invalid', 'edge'] as const) {
      out.push(...renderRows(bucket, form[bucket], 4));
    }
    out.push('  },');
  }
  out.push('}');
  return out.join('\n');
}

function renderRows(name: string, rows: readonly DataRow[], indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (rows.length === 0) return [`${pad}${name}: [],`];

  const out: string[] = [`${pad}${name}: [`];
  for (const row of rows) {
    out.push(`${pad}  {`);
    out.push(`${pad}    label: ${literal(row.label)},`);
    out.push(`${pad}    values: ${renderValues(row.values, indent + 4)},`);
    out.push(`${pad}    violates: ${row.violates === null ? 'null' : literal(row.violates)},`);
    out.push(`${pad}    expected: ${literal(row.expected)},`);
    out.push(`${pad}  },`);
  }
  out.push(`${pad}],`);
  return out;
}

function renderValues(values: Record<string, string>, indent: number): string {
  const entries = Object.entries(values);
  if (entries.length === 0) return '{}';
  const pad = ' '.repeat(indent);
  const body = entries.map(([name, value]) => `${pad}  ${propertyName(name)}: ${literal(value)},`);
  return ['{', ...body, `${pad}}`].join('\n');
}

/** A bare identifier where possible, a quoted key otherwise. */
function propertyName(name: string): string {
  return IDENTIFIER.test(name) && !RESERVED.has(name) ? name : literal(name);
}

/** How a field is reached from `values`: `.email`, or `['first-name']` when it must be quoted. */
function memberAccess(name: string): string {
  return IDENTIFIER.test(name) && !RESERVED.has(name) ? `.${name}` : `[${literal(name)}]`;
}

/** A safe TypeScript string literal, including the line separators JSON leaves raw. */
function literal(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
