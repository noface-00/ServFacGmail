import type { Server } from 'node:http';
import { Request, Response } from 'express';
import { prisma } from './prisma.js';
import { positiveIntFromEnv } from './gmail.util.js';

const DATABASE_TIMEOUT_MS = 2000;
const SHUTDOWN_TIMEOUT_MS = positiveIntFromEnv('SHUTDOWN_TIMEOUT_MS', 25_000);
const REQUIRED_ENV = ['SERVICE_API_KEY', 'DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI'];

let shuttingDown = false;
/** Shared by simultaneous probes, so a blocked database does not use up the connection pool. */
let databaseProbe: Promise<unknown> | undefined;

async function databaseAnswers(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), DATABASE_TIMEOUT_MS);
    });
    databaseProbe ??= Promise.resolve(prisma.$queryRaw`SELECT 1`).finally(() => { databaseProbe = undefined; });
    await Promise.race([databaseProbe, timeout]);
    return true;
  } catch (error: any) {
    console.error('Readiness: the database does not answer:', error?.code ?? error?.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the service can do its job. Public, so it does not say which variable is missing (the log does). */
export const ready = async (_req: Request, res: Response): Promise<void> => {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (!/^[0-9a-f]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY ?? '')) missing.push('TOKEN_ENCRYPTION_KEY');
  if (missing.length > 0) console.error('Readiness: missing or invalid configuration:', missing.join(', '));

  const checks = { config: missing.length === 0, database: await databaseAnswers() };
  const ok = checks.config && checks.database && !shuttingDown;
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'unavailable', checks });
};

/**
 * Stops accepting connections, waits for the requests in progress (at most `timeoutMs`) and then
 * runs `cleanup`. Resolves to false when it had to cut requests off.
 */
export async function closeGracefully(server: Server, cleanup: () => Promise<unknown>, timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<boolean> {
  shuttingDown = true;
  let timer: NodeJS.Timeout | undefined;
  const closed = new Promise<boolean>((resolve) => server.close(() => resolve(true)));
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const finished = await Promise.race([closed, timeout]);
  clearTimeout(timer);
  if (!finished) {
    server.closeAllConnections();
    await closed;
  }
  await cleanup();
  return finished;
}

/** Closes gracefully on SIGTERM (deployments) and SIGINT (Ctrl+C). */
export function handleShutdownSignals(server: Server): void {
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    console.log(`${signal} received, waiting for the requests in progress...`);
    // In case the cleanup hangs too. Below the 30 s that docker-compose waits before killing.
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS + 3000).unref();
    const finished = await closeGracefully(server, async () => {
      // Audit rows are written when each response closes: let them start before disconnecting.
      await new Promise((resolve) => setTimeout(resolve, 250));
      await prisma.$disconnect();
    }).catch((error) => {
      console.error('Shutdown failed:', error);
      return false;
    });
    console.log(finished ? 'Shut down cleanly' : 'Shut down cutting requests off');
    process.exit(finished ? 0 : 1);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
