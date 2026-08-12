import type { FastifyReply } from 'fastify';
import type { ZodError } from 'zod';
import type { ProjectConfig } from '@sts/core/types';
import { getProject } from './db.js';
import { isValidProjectId } from './paths.js';

/**
 * Error envelope. `error` is the human-readable string on purpose: the web
 * client renders `body.error ?? body.message` directly, and Fastify's own
 * default errors use the same top-level shape.
 */
export interface ApiErrorBody {
  statusCode: number;
  code: string;
  error: string;
  message: string;
  details?: unknown;
}

export function fail(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): FastifyReply {
  const body: ApiErrorBody = { statusCode: status, code, error: message, message };
  if (details !== undefined) body.details = details;
  return reply.status(status).send(body);
}

export function formatZodError(error: ZodError): unknown {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
    message: issue.message,
  }));
}

/**
 * Validates `:id` against the slug guard before it is ever turned into a path.
 * Returns null and writes a 400 when it is not a legal project id.
 */
export function takeProjectId(reply: FastifyReply, raw: unknown): string | null {
  if (typeof raw !== 'string' || !isValidProjectId(raw)) {
    void fail(
      reply,
      400,
      'invalid_project_id',
      'Project id must consist of lowercase letters, digits and hyphens.',
    );
    return null;
  }
  return raw;
}

/** Validated id + existing project, or null after writing 400/404. */
export function takeProject(reply: FastifyReply, raw: unknown): ProjectConfig | null {
  const id = takeProjectId(reply, raw);
  if (id === null) return null;
  const project = getProject(id);
  if (project === null) {
    void fail(reply, 404, 'project_not_found', `No project with id ${id}.`);
    return null;
  }
  return project;
}
