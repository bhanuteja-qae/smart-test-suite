import { readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Prompt loading and `{{variable}}` interpolation.
 *
 * Resolution order for a prompt named `01-analyze-site`:
 *   1. `${overrideDir}/01-analyze-site.md`  (per-project customisation, optional)
 *   2. `${builtinDir}/01-analyze-site.md`   (the prompts/ directory shipped with the repo)
 *
 * No frontmatter, no partials, no conditionals: a prompt is a markdown file with
 * `{{placeholders}}`. Anything cleverer belongs in the caller.
 */

/** The prompts this package ships. Not enforced — `render` accepts any name. */
export const BUILTIN_PROMPTS = [
  '01-analyze-site',
  '02-plan-testcases',
  '03-generate-testdata',
  '04-write-ui-specs',
  '05-write-api-specs',
  '06-heal-selector',
  '07-visual-review',
] as const;

export type BuiltinPromptName = (typeof BUILTIN_PROMPTS)[number];

/** Values are stringified: strings verbatim, everything else as pretty JSON. */
export type PromptVars = Record<string, unknown>;

export interface PromptLoaderOptions {
  /** Directory holding the shipped prompts. Auto-detected when omitted. */
  builtinDir?: string;
  /** Directory of user overrides, searched first. */
  overrideDir?: string | null;
  /** Cache file contents in memory (default true). Disable while iterating on prompts. */
  cache?: boolean;
}

export class PromptNotFoundError extends Error {
  readonly promptName: string;
  readonly searched: string[];
  constructor(promptName: string, searched: string[]) {
    super(`Prompt "${promptName}" not found. Looked in:\n${searched.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'PromptNotFoundError';
    this.promptName = promptName;
    this.searched = searched;
  }
}

export class PromptRenderError extends Error {
  readonly promptName: string;
  readonly missing: string[];
  constructor(promptName: string, missing: string[]) {
    super(`Prompt "${promptName}" has unfilled placeholders: ${missing.join(', ')}`);
    this.name = 'PromptRenderError';
    this.promptName = promptName;
    this.missing = missing;
  }
}

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;

export class PromptLoader {
  private readonly explicitBuiltinDir: string | undefined;
  private readonly overrideDir: string | null;
  private readonly useCache: boolean;
  private readonly cache = new Map<string, string>();
  private detectedBuiltinDir: string | undefined;

  constructor(options: PromptLoaderOptions = {}) {
    this.explicitBuiltinDir = options.builtinDir;
    this.overrideDir = options.overrideDir ?? null;
    this.useCache = options.cache ?? true;
  }

  /** Absolute path the given name resolves to, honouring the override directory. */
  async resolvePath(name: string): Promise<string> {
    const file = `${sanitiseName(name)}.md`;
    const searched: string[] = [];

    if (this.overrideDir !== null) {
      const candidate = join(resolve(this.overrideDir), file);
      searched.push(candidate);
      if (await exists(candidate)) return candidate;
    }

    const builtin = join(await this.builtinDir(), file);
    searched.push(builtin);
    if (await exists(builtin)) return builtin;

    throw new PromptNotFoundError(name, searched);
  }

  /** Raw template text, placeholders untouched. */
  async load(name: string): Promise<string> {
    const cached = this.cache.get(name);
    if (this.useCache && cached !== undefined) return cached;

    const path = await this.resolvePath(name);
    const text = await readFile(path, 'utf8');
    if (this.useCache) this.cache.set(name, text);
    return text;
  }

  /** Load a template and substitute every `{{placeholder}}`. Throws if any is unfilled. */
  async render(name: string, vars: PromptVars = {}): Promise<string> {
    const template = await this.load(name);
    const { text, missing } = interpolate(template, vars);
    if (missing.length > 0) throw new PromptRenderError(name, missing);
    return text;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private async builtinDir(): Promise<string> {
    if (this.explicitBuiltinDir !== undefined) return resolve(this.explicitBuiltinDir);
    this.detectedBuiltinDir ??= await findBuiltinPromptDir();
    return this.detectedBuiltinDir;
  }
}

/**
 * Substitute `{{name}}` placeholders. Strings are inserted verbatim; other values
 * are pretty-printed JSON so an inventory summary can be passed straight through.
 * Returns the names of placeholders that had no matching variable.
 */
export function interpolate(template: string, vars: PromptVars): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const text = template.replace(PLACEHOLDER, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      missing.add(key);
      return match;
    }
    return stringifyVar(vars[key]);
  });
  return { text, missing: [...missing] };
}

function stringifyVar(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return JSON.stringify(value, null, 2);
}

function sanitiseName(name: string): string {
  const trimmed = name.trim().replace(/\.md$/i, '');
  if (trimmed === '' || trimmed.includes('..') || isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
    throw new Error(`Invalid prompt name: ${JSON.stringify(name)}`);
  }
  return trimmed;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the repo's `prompts/` directory. `STS_PROMPT_DIR` wins; otherwise walk up
 * from this module until a directory containing `prompts/01-analyze-site.md` shows
 * up, which works from both `src/llm` and the compiled `dist/llm`.
 */
async function findBuiltinPromptDir(): Promise<string> {
  const fromEnv = process.env['STS_PROMPT_DIR'];
  if (fromEnv !== undefined && fromEnv !== '') return resolve(fromEnv);

  const sentinel = `${BUILTIN_PROMPTS[0]}.md`;
  let dir = dirname(fileURLToPath(import.meta.url));

  for (;;) {
    const candidate = join(dir, 'prompts');
    if (await exists(join(candidate, sentinel))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Fall back to the layout this file ships in: <repo>/packages/core/{src,dist}/llm.
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../prompts');
}

let defaultLoader = new PromptLoader();

/** Point the module-level `render`/`loadPrompt` at different directories. */
export function configurePrompts(options: PromptLoaderOptions = {}): PromptLoader {
  defaultLoader = new PromptLoader(options);
  return defaultLoader;
}

export function getPromptLoader(): PromptLoader {
  return defaultLoader;
}

/** Render a prompt with the module-level loader. */
export function render(name: string, vars: PromptVars = {}): Promise<string> {
  return defaultLoader.render(name, vars);
}

/** Load a prompt's raw template text with the module-level loader. */
export function loadPrompt(name: string): Promise<string> {
  return defaultLoader.load(name);
}
