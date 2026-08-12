import { buildApp } from './app.js';
import { closeDb, failStaleRuns, initDb } from './db.js';
import { ensureDataDir } from './paths.js';
import { getQueue } from './queue.js';

function envInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export async function main(): Promise<void> {
  const port = envInt('PORT', 3000);
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const shutdownGraceMs = envInt('SHUTDOWN_GRACE_MS', 10_000);

  ensureDataDir();
  const dbFile = initDb();

  const app = await buildApp();
  app.log.info({ dbFile }, 'Database ready');

  // Runs left mid-flight by a previous process can never complete.
  const reconciled = failStaleRuns();
  if (reconciled > 0) {
    app.log.warn({ reconciled }, 'Marked orphaned runs as errored');
  }

  const queue = getQueue();
  app.log.info({ concurrency: queue.concurrency }, 'Run queue ready');

  await app.listen({ port, host });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down');
    try {
      // Stop taking new work first, then let in-flight children finish.
      await queue.shutdown(shutdownGraceMs);
      await app.close();
    } catch (error) {
      app.log.error({ err: error }, 'Error during shutdown');
    } finally {
      closeDb();
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'Unhandled rejection');
  });
  process.on('uncaughtException', (error) => {
    app.log.error({ err: error }, 'Uncaught exception');
  });
}

main().catch((error: unknown) => {
  console.error('Failed to start @sts/server:', error);
  process.exitCode = 1;
});
