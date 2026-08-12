import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyError, FastifyInstance, FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';
import { fail, formatZodError } from './http.js';
import { InvalidProjectIdError, PathEscapeError, dataDir } from './paths.js';
import { getQueue } from './queue.js';
import { artifactRoutes } from './routes/artifacts.js';
import { eventRoutes } from './routes/events.js';
import { projectRoutes } from './routes/projects.js';
import { runRoutes } from './routes/runs.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface BuildAppOptions {
  /** Overrides the auto-detected `packages/web/dist` location. */
  webDist?: string;
  logger?: FastifyServerOptions['logger'];
}

/** `packages/server/{src,dist}/app.ts` → `packages/web/dist`. */
export function defaultWebDist(): string {
  const configured = process.env.WEB_DIST?.trim();
  if (configured && configured.length > 0) return path.resolve(configured);
  return path.resolve(here, '..', '..', 'web', 'dist');
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? true,
    // Behind no proxy by design, but keep request ids stable for log tailing.
    disableRequestLogging: false,
    bodyLimit: 2 * 1024 * 1024,
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof InvalidProjectIdError || error instanceof PathEscapeError) {
      return fail(reply, 400, 'invalid_path', error.message);
    }
    if (error instanceof ZodError) {
      return fail(reply, 400, 'invalid_body', 'Payload failed validation.', formatZodError(error));
    }
    const status = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'Unhandled error');
    return fail(
      reply,
      status,
      error.code ?? (status >= 500 ? 'internal_error' : 'request_error'),
      status >= 500 ? 'Internal server error.' : error.message,
    );
  });

  await app.register(
    async (api) => {
      api.get('/health', async () => {
        const queue = getQueue();
        return {
          status: 'ok',
          dataDir: dataDir(),
          queue: queue.stats(),
          uptimeSeconds: Math.round(process.uptime()),
        };
      });
      await api.register(projectRoutes);
      await api.register(runRoutes);
      await api.register(artifactRoutes);
      await api.register(eventRoutes);
    },
    { prefix: '/api' },
  );

  // --- SPA ----------------------------------------------------------------
  const webDist = options.webDist ?? defaultWebDist();
  const spaIndex = path.join(webDist, 'index.html');

  if (existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      index: ['index.html'],
      wildcard: false,
      cacheControl: true,
      maxAge: '5m',
    });
  } else {
    app.log.warn(
      { webDist },
      'Web bundle not found; serving the API only. Build packages/web to enable the dashboard.',
    );
  }

  app.setNotFoundHandler((request, reply) => {
    const url = request.raw.url ?? '/';
    const isApi = url === '/api' || url.startsWith('/api/');
    const isRead = request.method === 'GET' || request.method === 'HEAD';

    if (!isApi && isRead && existsSync(spaIndex)) {
      // SPA deep link: hand back the shell and let the client router sort it out.
      return reply
        .status(200)
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(createReadStream(spaIndex));
    }
    return fail(reply, 404, 'not_found', `Route ${request.method} ${url} not found.`);
  });

  return app;
}

export default buildApp;
