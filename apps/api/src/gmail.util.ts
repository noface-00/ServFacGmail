/**
 * Helpers for talking to the Gmail API efficiently: retries with backoff on transient errors,
 * bounded concurrency, and detection of revoked/expired OAuth grants.
 */

/** Thrown when Google rejects the stored refresh token: the account must be connected again. */
export class GmailReauthRequiredError extends Error {
  constructor(cause?: unknown) {
    super(`Gmail authorization expired or was revoked (invalid_grant)${cause instanceof Error ? `: ${cause.message}` : ''}`);
    this.name = 'GmailReauthRequiredError';
  }
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND']);

function statusOf(err: any): number | undefined {
  const status = err?.response?.status ?? err?.status ?? (typeof err?.code === 'number' ? err.code : undefined);
  return typeof status === 'number' ? status : undefined;
}

/** True when the error is Google refusing the refresh token (revoked, expired or password changed). */
export function isInvalidGrant(err: any): boolean {
  return err?.response?.data?.error === 'invalid_grant' || /invalid_grant/.test(String(err?.message ?? ''));
}

/** Transient failures worth retrying: rate limits, Google 5xx and network resets. */
export function isRetryableGmailError(err: any): boolean {
  if (isInvalidGrant(err)) return false;
  const status = statusOf(err);
  if (status !== undefined) {
    if (RETRYABLE_STATUS.has(status)) return true;
    // Gmail reports per-user quota exhaustion as 403 with a rate-limit reason.
    const reason = err?.response?.data?.error?.errors?.[0]?.reason ?? err?.errors?.[0]?.reason;
    return status === 403 && (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded');
  }
  return typeof err?.code === 'string' && RETRYABLE_CODES.has(err.code);
}

function retryAfterMs(err: any): number | undefined {
  const header = err?.response?.headers?.['retry-after'];
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export interface RetryOptions {
  /** Total attempts including the first one. */
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Stops retrying (and starting) once aborted, e.g. when the client disconnected. */
  signal?: AbortSignal;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, retrying transient Gmail errors with exponential backoff and full jitter
 * (honouring `Retry-After`). Non-retryable errors and the last failure are rethrown as is,
 * except `invalid_grant`, which becomes `GmailReauthRequiredError`.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 8000;
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      if (isInvalidGrant(err)) throw new GmailReauthRequiredError(err);
      if (attempt >= attempts || !isRetryableGmailError(err)) throw err;
      const backoff = Math.min(max, base * 2 ** (attempt - 1));
      const delay = Math.min(max, retryAfterMs(err) ?? Math.random() * backoff);
      await sleep(delay);
    }
  }
}

/**
 * Maps `items` through `fn` with at most `limit` calls in flight, keeping the input order. After a
 * failure it starts no more calls, and rejects once the ones in flight have finished.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker);
  await Promise.allSettled(workers);
  await Promise.all(workers); // rethrows the first failure
  return results;
}

/** Reads a positive integer from the environment, falling back when unset or invalid. */
export function positiveIntFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Messages processed in parallel per scan (Gmail allows ~250 quota units/s per user; a get costs 5). */
export const SCAN_CONCURRENCY = positiveIntFromEnv('SCAN_CONCURRENCY', 8);
