import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AuthConfig, CrawlPolicy, ProjectConfig } from '@sts/core/types';
import {
  deleteProject,
  insertProject,
  latestRunByProject,
  listProjects,
  listRunsByProject,
  projectExists,
  updateProject,
} from '../db.js';
import { fail, formatZodError, takeProject, takeProjectId } from '../http.js';
import { ensureProjectDirs, projectDir } from '../paths.js';
import { getQueue } from '../queue.js';

/**
 * Mirror the config into the project directory. The CLI reads project.json from
 * the mounted volume rather than the database, so it stays runnable standalone
 * and the config sits next to the tests it produced, where the user can see it.
 * The database row remains the source of truth for the API.
 */
function writeProjectFile(config: ProjectConfig): void {
  writeFileSync(
    path.join(projectDir(config.id), 'project.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Create payload: ProjectConfig minus the two server-assigned fields.
 * Unknown keys (including a client-supplied `id`) are ignored, not rejected.
 */
const CreateProjectBody = ProjectConfig.omit({ id: true, createdAt: true });

/**
 * Patch payload: every field optional. `crawl` is accepted partially and
 * deep-merged; `auth` is a discriminated union so it is replaced wholesale.
 */
const UpdateProjectBody = z.object({
  name: z.string().min(1).optional(),
  targetUrl: z.string().url().optional(),
  crawl: CrawlPolicy.partial().optional(),
  auth: AuthConfig.optional(),
  allowWrites: z.boolean().optional(),
  healEnabled: z.boolean().optional(),
  browsers: z.array(z.enum(['chromium', 'firefox', 'webkit'])).min(1).optional(),
});

const MAX_SLUG_LENGTH = 40;

export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'project';
}

/** Slug of the name plus a short random suffix, e.g. `acme-shop-3f9a12`. */
export function generateProjectId(name: string, exists = projectExists): string {
  const base = slugify(name);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${base}-${randomBytes(4).toString('hex').slice(0, 6)}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base}-${randomBytes(8).toString('hex')}`;
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

export const projectRoutes: FastifyPluginAsync = async (app) => {
  // ProjectConfig + `lastRun`, which the dashboard's project list renders.
  app.get('/projects', async () => {
    const latest = latestRunByProject();
    return listProjects().map((project) => ({
      ...project,
      lastRun: latest.get(project.id) ?? null,
    }));
  });

  app.post('/projects', async (request, reply) => {
    const parsed = CreateProjectBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(reply, 400, 'invalid_body', 'Project payload failed validation.', formatZodError(parsed.error));
    }

    const id = generateProjectId(parsed.data.name);
    const config = ProjectConfig.parse({
      ...parsed.data,
      id,
      createdAt: new Date().toISOString(),
    });

    ensureProjectDirs(config.id);
    insertProject(config);
    writeProjectFile(config);

    return reply.status(201).header('location', `/api/projects/${config.id}`).send(config);
  });

  app.get<{ Params: { id: string } }>('/projects/:id', async (request, reply) => {
    const project = takeProject(reply, request.params.id);
    if (project === null) return reply;
    return project;
  });

  app.patch<{ Params: { id: string } }>('/projects/:id', async (request, reply) => {
    const existing = takeProject(reply, request.params.id);
    if (existing === null) return reply;

    const parsed = UpdateProjectBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(reply, 400, 'invalid_body', 'Patch payload failed validation.', formatZodError(parsed.error));
    }

    const patch = stripUndefined(parsed.data as Record<string, unknown>);
    const crawlPatch = parsed.data.crawl;
    const merged = ProjectConfig.safeParse({
      ...existing,
      ...patch,
      crawl:
        crawlPatch === undefined
          ? existing.crawl
          : { ...existing.crawl, ...stripUndefined(crawlPatch as Record<string, unknown>) },
      // Immutable, whatever the client sent.
      id: existing.id,
      createdAt: existing.createdAt,
    });
    if (!merged.success) {
      return fail(
        reply,
        400,
        'invalid_body',
        'Patch produced an invalid project config.',
        formatZodError(merged.error),
      );
    }

    const saved = updateProject(merged.data);
    writeProjectFile(merged.data);
    return saved;
  });

  app.delete<{ Params: { id: string } }>('/projects/:id', async (request, reply) => {
    const id = takeProjectId(reply, request.params.id);
    if (id === null) return reply;
    if (!projectExists(id)) {
      return fail(reply, 404, 'project_not_found', `No project with id ${id}.`);
    }

    // Stop anything still executing before the files disappear underneath it.
    const queue = getQueue();
    for (const run of listRunsByProject(id)) {
      if (queue.isActive(run.id)) queue.cancel(run.id);
    }

    deleteProject(id);
    try {
      rmSync(projectDir(id), { recursive: true, force: true });
    } catch (error) {
      request.log.warn({ err: error, projectId: id }, 'Failed to remove project directory');
    }

    return reply.status(204).send();
  });
};

export default projectRoutes;
