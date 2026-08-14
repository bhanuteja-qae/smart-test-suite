import { createReadStream } from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { fail, takeProject } from '../http.js';
import {
  PathEscapeError,
  artifactPath,
  projectDir,
  projectSubdir,
  reportDir,
  resolveWithin,
  type ArtifactKind,
} from '../paths.js';

/** Sub-directories exposed by GET /specs, in the order they are listed. */
const SPEC_SOURCES = [
  { dir: 'tests', kind: 'spec', extensions: ['.ts', '.js'] },
  { dir: 'pages', kind: 'pageObject', extensions: ['.ts', '.js'] },
  { dir: 'fixtures', kind: 'fixture', extensions: ['.json', '.ts', '.js', '.csv'] },
  { dir: 'features', kind: 'feature', extensions: ['.feature'] },
] as const;

const MAX_SPEC_FILES = 500;
const MAX_SPEC_FILE_BYTES = 512 * 1024;
const MAX_SPEC_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_WALK_DEPTH = 6;

export interface SpecFile {
  /** Path relative to the project directory, always POSIX-separated. */
  path: string;
  kind: (typeof SPEC_SOURCES)[number]['kind'];
  bytes: number;
  modifiedAt: string;
  content: string;
  truncated: boolean;
}

const CONTENT_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/plain; charset=utf-8'],
  ['.feature', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.webm', 'video/webm'],
  ['.mp4', 'video/mp4'],
  ['.zip', 'application/zip'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
]);

export function contentTypeFor(file: string): string {
  return CONTENT_TYPES.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream';
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    ((error as { code?: string }).code === 'ENOENT' ||
      (error as { code?: string }).code === 'ENOTDIR')
  );
}

/** Reads a stage artifact, validates it is JSON, streams the raw text back. */
async function sendJsonFile(reply: FastifyReply, file: string, label: string): Promise<FastifyReply> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return fail(
        reply,
        404,
        'artifact_not_found',
        `No ${label} yet. Run the stage that produces ${path.basename(file)} first.`,
      );
    }
    throw error;
  }
  try {
    JSON.parse(raw);
  } catch {
    return fail(
      reply,
      500,
      'artifact_corrupt',
      `${path.basename(file)} exists but is not valid JSON. It may still be being written.`,
    );
  }
  // Already serialised — hand the bytes straight through.
  return reply.type('application/json; charset=utf-8').send(raw);
}

async function walkSpecDir(
  /** Reported paths are relative to this (the project directory). */
  relativeTo: string,
  root: string,
  kind: SpecFile['kind'],
  extensions: readonly string[],
  budget: { files: number; bytes: number },
): Promise<SpecFile[]> {
  const out: SpecFile[] = [];

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || budget.files <= 0 || budget.bytes <= 0) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (budget.files <= 0 || budget.bytes <= 0) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        await visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue; // skip symlinks, sockets, fifos
      if (!extensions.includes(path.extname(entry.name).toLowerCase())) continue;

      const info = await stat(full);
      const truncated = info.size > MAX_SPEC_FILE_BYTES;
      const handle = await readFile(full, 'utf8');
      const content = truncated ? handle.slice(0, MAX_SPEC_FILE_BYTES) : handle;
      budget.files -= 1;
      budget.bytes -= Buffer.byteLength(content, 'utf8');
      out.push({
        path: path.relative(relativeTo, full).split(path.sep).join('/'),
        kind,
        bytes: info.size,
        modifiedAt: info.mtime.toISOString(),
        content,
        truncated,
      });
    }
  };

  await visit(root, 0);
  return out;
}

export const artifactRoutes: FastifyPluginAsync = async (app) => {
  const jsonRoutes: Array<{ route: string; kind: ArtifactKind; label: string }> = [
    { route: 'inventory', kind: 'inventory', label: 'site inventory' },
    { route: 'profile', kind: 'profile', label: 'site profile' },
    { route: 'plan', kind: 'plan', label: 'test plan' },
    { route: 'testdata', kind: 'testdata', label: 'test data set' },
  ];

  for (const { route, kind, label } of jsonRoutes) {
    app.get<{ Params: { id: string } }>(`/projects/:id/${route}`, async (request, reply) => {
      const project = takeProject(reply, request.params.id);
      if (project === null) return reply;
      return sendJsonFile(reply, artifactPath(project.id, kind), label);
    });
  }

  /** Read-only listing of everything codegen wrote, with contents inlined. */
  app.get<{ Params: { id: string } }>('/projects/:id/specs', async (request, reply) => {
    const project = takeProject(reply, request.params.id);
    if (project === null) return reply;
    const id = project.id;

    const root = projectDir(id);
    const budget = { files: MAX_SPEC_FILES, bytes: MAX_SPEC_TOTAL_BYTES };
    const files: SpecFile[] = [];
    for (const source of SPEC_SOURCES) {
      files.push(
        ...(await walkSpecDir(
          root,
          projectSubdir(id, source.dir),
          source.kind,
          source.extensions,
          budget,
        )),
      );
    }
    return {
      files,
      truncated: budget.files <= 0 || budget.bytes <= 0,
    };
  });

  app.get<{ Params: { id: string } }>('/projects/:id/report', async (request, reply) => {
    const project = takeProject(reply, request.params.id);
    if (project === null) return reply;
    const id = project.id;
    // Report assets are referenced relatively; keep the trailing slash so they
    // resolve under .../report/ rather than .../projects/<id>/.
    return reply.redirect(`/api/projects/${id}/report/`, 302);
  });

  app.get<{ Params: { id: string; '*': string } }>(
    '/projects/:id/report/*',
    async (request, reply) => {
      const project = takeProject(reply, request.params.id);
      if (project === null) return reply;
      const id = project.id;

      const root = reportDir(id);
      const requested = request.params['*'] ?? '';
      let target: string;
      try {
        target = resolveWithin(root, requested.length === 0 ? 'index.html' : requested);
      } catch (error) {
        if (error instanceof PathEscapeError) {
          return fail(reply, 400, 'invalid_path', error.message);
        }
        throw error;
      }

      let info: Stats;
      try {
        info = await stat(target);
        if (info.isDirectory()) {
          target = path.join(target, 'index.html');
          info = await stat(target);
        }
        // Defeat symlinks planted inside the report directory.
        const real = await realpath(target);
        const realRoot = await realpath(root);
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
          return fail(reply, 400, 'invalid_path', 'Resolved file lies outside the report directory.');
        }
      } catch (error) {
        if (isEnoent(error)) {
          return fail(
            reply,
            404,
            'report_not_found',
            `No Playwright report for project ${id}. Run the "test" stage first.`,
          );
        }
        throw error;
      }

      return reply
        .type(contentTypeFor(target))
        .header('content-length', String(info.size))
        .header('last-modified', info.mtime.toUTCString())
        .header('cache-control', 'no-cache')
        .send(createReadStream(target));
    },
  );
};

export default artifactRoutes;
