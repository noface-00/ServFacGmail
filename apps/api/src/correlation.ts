import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      correlationId?: string;
    }
  }
}

/** Header used by CarMora / Manager to trace one request across services. */
export const CORRELATION_HEADER = 'x-correlation-id';

// Only ids that are safe to echo in a header and print in a log line.
const VALID_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const storage = new AsyncLocalStorage<string>();

/** The correlation id of the request being handled, if any. */
export const getCorrelationId = (): string | undefined => storage.getStore();

/**
 * Takes the caller's `x-correlation-id` (or generates one), returns it in the response header and
 * keeps it for the rest of the request, so every log line can carry it.
 * Register it after body parsing: body-parser's stream callbacks lose the async context.
 */
export const correlationId = (req: Request, res: Response, next: NextFunction): void => {
  const incoming = req.get(CORRELATION_HEADER);
  const id = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
  req.correlationId = id;
  res.setHeader(CORRELATION_HEADER, id);
  storage.run(id, next);
};

let consolePatched = false;

/** Prefixes `console.log/info/warn/error` with `[correlationId]` while a request is being handled. */
export function prefixConsoleWithCorrelationId(): void {
  if (consolePatched) return;
  consolePatched = true;
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const id = storage.getStore();
      if (id) original(`[${id}]`, ...args);
      else original(...args);
    };
  }
}
