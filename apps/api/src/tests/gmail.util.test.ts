import {
  GmailReauthRequiredError,
  isRetryableGmailError,
  mapWithConcurrency,
  withRetry,
} from '../gmail.util.js';

const httpError = (status: number, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, headers: {}, ...extra } });

describe('gmail.util', () => {
  describe('withRetry', () => {
    const sleep = jest.fn().mockResolvedValue(undefined);

    beforeEach(() => sleep.mockClear());

    test.each([429, 500, 503])('retries a %i and returns the later success', async (status) => {
      const fn = jest.fn().mockRejectedValueOnce(httpError(status)).mockResolvedValueOnce('ok');

      await expect(withRetry(fn, { sleep })).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    test.each([400, 404])('does not retry a %i', async (status) => {
      const fn = jest.fn().mockRejectedValue(httpError(status));

      await expect(withRetry(fn, { sleep })).rejects.toThrow(`HTTP ${status}`);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    test('gives up after the configured attempts and rethrows the last error', async () => {
      const fn = jest.fn().mockRejectedValue(httpError(503));

      await expect(withRetry(fn, { sleep, attempts: 3 })).rejects.toThrow('HTTP 503');
      expect(fn).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(2);
    });

    test('honours Retry-After (seconds), capped by maxDelayMs', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce(httpError(429, { headers: { 'retry-after': '2' } }))
        .mockResolvedValueOnce('ok');

      await withRetry(fn, { sleep, maxDelayMs: 10_000 });
      expect(sleep).toHaveBeenCalledWith(2000);
    });

    test('retries network resets', async () => {
      const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      const fn = jest.fn().mockRejectedValueOnce(reset).mockResolvedValueOnce('ok');

      await expect(withRetry(fn, { sleep })).resolves.toBe('ok');
    });

    test('turns invalid_grant into GmailReauthRequiredError without retrying', async () => {
      const revoked = Object.assign(new Error('invalid_grant'), {
        response: { status: 400, data: { error: 'invalid_grant' } },
      });
      const fn = jest.fn().mockRejectedValue(revoked);

      await expect(withRetry(fn, { sleep })).rejects.toBeInstanceOf(GmailReauthRequiredError);
      expect(fn).toHaveBeenCalledTimes(1);
    });
  });

  describe('isRetryableGmailError', () => {
    test('treats a 403 rate-limit reason as retryable, other 403s not', () => {
      const rateLimited = httpError(403, { data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } });
      expect(isRetryableGmailError(rateLimited)).toBe(true);
      expect(isRetryableGmailError(httpError(403))).toBe(false);
    });

    test('does not retry plain errors without status or network code', () => {
      expect(isRetryableGmailError(new Error('boom'))).toBe(false);
    });
  });

  describe('mapWithConcurrency', () => {
    test('after a failure starts nothing else and waits for the calls in flight', async () => {
      const events: string[] = [];
      const slow = async (n: number) => {
        events.push(`start ${n}`);
        if (n === 1) throw new Error('boom');
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push(`end ${n}`);
      };
      await expect(mapWithConcurrency([1, 2, 3, 4], 2, slow)).rejects.toThrow('boom');
      expect(events).toEqual(['start 1', 'start 2', 'end 2']);
    });

    test('keeps the input order', async () => {
      const result = await mapWithConcurrency([30, 10, 20], 3, async (ms, i) => {
        await new Promise((r) => setTimeout(r, ms));
        return i;
      });
      expect(result).toEqual([0, 1, 2]);
    });

    test('never runs more than the limit at once', async () => {
      let inFlight = 0;
      let peak = 0;
      await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), 4, async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
      });
      expect(peak).toBe(4);
    });

    test('handles an empty list', async () => {
      await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
    });
  });
});
