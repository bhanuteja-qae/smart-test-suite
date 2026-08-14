import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Every project id must be a slug. This is the single choke point that makes
 * path traversal impossible: no dots, no slashes, no uppercase, no unicode.
 */
export const PROJECT_ID_PATTERN = /^[a-z0-9-]+$/;
const MAX_PROJECT_ID_LENGTH = 64;

export class InvalidProjectIdError extends Error {
  readonly statusCode = 400;
  readonly id: string;
  constructor(id: string) {
    super(`Invalid project id: ${JSON.stringify(id)}. Must match ${PROJECT_ID_PATTERN}.`);
    this.name = 'InvalidProjectIdError';
    this.id = id;
  }
}

export class PathEscapeError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'PathEscapeError';
  }
}

export function isValidProjectId(id: string): boolean {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= MAX_PROJECT_ID_LENGTH &&
    PROJECT_ID_PATTERN.test(id)
  );
}

/** Throws {@link InvalidProjectIdError} unless `id` is a safe slug. */
export function assertProjectId(id: string): string {
  if (!isValidProjectId(id)) throw new InvalidProjectIdError(id);
  return id;
}

let cachedDataDir: string | null = null;

/** Root of all mutable state. `DATA_DIR` env var, default `/data`. */
export function dataDir(): string {
  if (cachedDataDir === null) {
    const raw = process.env.DATA_DIR?.trim();
    cachedDataDir = path.resolve(raw && raw.length > 0 ? raw : '/data');
  }
  return cachedDataDir;
}

/** Test/boot hook: re-read `process.env.DATA_DIR` on the next call. */
export function resetDataDirCache(): void {
  cachedDataDir = null;
}

export function dbPath(): string {
  return path.join(dataDir(), 'smart-test-suite.db');
}

export function projectsRoot(): string {
  return path.join(dataDir(), 'projects');
}

export function projectDir(id: string): string {
  return path.join(projectsRoot(), assertProjectId(id));
}

/** Sub-directories every project gets. */
export const PROJECT_SUBDIRS = ['tests', 'pages', 'fixtures', 'features', 'reports'] as const;
export type ProjectSubdir = (typeof PROJECT_SUBDIRS)[number];

export function projectSubdir(id: string, sub: ProjectSubdir): string {
  return path.join(projectDir(id), sub);
}

/** Canonical on-disk names of the JSON artifacts each stage emits. */
export const ARTIFACT_FILES = {
  inventory: 'inventory.json',
  profile: 'profile.json',
  plan: 'plan.json',
  testdata: 'testdata.json',
} as const;
export type ArtifactKind = keyof typeof ARTIFACT_FILES;

export function artifactPath(id: string, kind: ArtifactKind): string {
  return path.join(projectDir(id), ARTIFACT_FILES[kind]);
}

export function reportDir(id: string): string {
  return projectSubdir(id, 'reports');
}

export function ensureDataDir(): string {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  mkdirSync(projectsRoot(), { recursive: true });
  return dir;
}

/** Creates `<DATA_DIR>/projects/<id>` and its sub-directories on demand. */
export function ensureProjectDirs(id: string): string {
  const dir = projectDir(id);
  mkdirSync(dir, { recursive: true });
  for (const sub of PROJECT_SUBDIRS) {
    mkdirSync(path.join(dir, sub), { recursive: true });
  }
  return dir;
}

export function projectDirExists(id: string): boolean {
  return existsSync(projectDir(id));
}

/**
 * Joins `relative` onto `root` and proves the result stays inside `root`.
 * Used when serving user-visible file trees (the Playwright HTML report),
 * where the tail of the URL is attacker-controlled.
 */
export function resolveWithin(root: string, relative: string): string {
  const normalisedRoot = path.resolve(root);
  const decoded = relative.split('/').filter((segment) => segment.length > 0);
  for (const segment of decoded) {
    if (segment === '.' || segment === '..' || segment.includes('\0')) {
      throw new PathEscapeError(`Illegal path segment: ${JSON.stringify(segment)}`);
    }
  }
  const target = path.resolve(normalisedRoot, ...decoded);
  if (target !== normalisedRoot && !target.startsWith(normalisedRoot + path.sep)) {
    throw new PathEscapeError(`Path escapes its root: ${relative}`);
  }
  return target;
}
