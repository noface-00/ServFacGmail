import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';

const mockQuery = jest.fn();
jest.mock('../prisma.js', () => ({ prisma: { $queryRaw: (...args: any[]) => mockQuery(...args) } }));

const valid = {
  SERVICE_API_KEY: 'k', DATABASE_URL: 'postgresql://x', TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
  GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REDIRECT_URI: 'http://localhost/cb',
};

describe('lifecycle', () => {
  const originalEnv = process.env;
  let lifecycle: typeof import('../lifecycle.js');
  let errorSpy: jest.SpyInstance;
  const ready = () => request(express().get('/ready', lifecycle.ready)).get('/ready');

  beforeEach(() => {
    jest.resetModules(); // shutting down is remembered by the module
    lifecycle = require('../lifecycle.js');
    process.env = { ...originalEnv, ...valid };
    mockQuery.mockReset().mockResolvedValue([{ ok: 1 }]);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  test('ready: 200 when the configuration and the database are fine', async () => {
    const response = await ready();
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok', checks: { config: true, database: true } });
  });

  test.each([['SERVICE_API_KEY', ''], ['TOKEN_ENCRYPTION_KEY', 'too-short']])('ready: 503 with a bad %s, named only in the log', async (name, value) => {
    process.env[name] = value;
    const response = await ready();
    expect(response.status).toBe(503);
    expect(response.body.checks).toEqual({ config: false, database: true });
    expect(response.text).not.toContain(name);
    expect(JSON.stringify(errorSpy.mock.calls)).toContain(name);
  });

  test.each([
    ['fails', () => Promise.reject(new Error('secret-host refused'))],
    ['does not answer', () => new Promise(() => {})],
  ])('ready: 503 when the database %s', async (_name, query) => {
    mockQuery.mockImplementation(query);
    const response = await ready();
    expect(response.status).toBe(503);
    expect(response.body.checks).toEqual({ config: true, database: false });
    expect(response.text).not.toContain('secret-host');
  });

  test('ready: probes of a blocked database share one query', async () => {
    mockQuery.mockImplementation(() => new Promise(() => {}));
    const responses = await Promise.all([ready(), ready(), ready()]);
    expect(responses.map((r) => r.status)).toEqual([503, 503, 503]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  describe('closeGracefully', () => {
    let finish: () => void;
    let server: http.Server;
    let inProgress: Promise<number | string>;

    beforeEach(async () => {
      let arrived: () => void;
      const received = new Promise<void>((resolve) => { arrived = resolve; });
      server = http.createServer((_req, res) => { finish = () => res.end('done'); arrived(); });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as AddressInfo;
      inProgress = new Promise((resolve) => {
        http.get({ port }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', () => resolve('cut off'));
      });
      await received;
    });

    test('waits for the request in progress, then cleans up; meanwhile it is not ready', async () => {
      const cleanup = jest.fn().mockResolvedValue(undefined);
      const closing = lifecycle.closeGracefully(server, cleanup, 5000);
      expect((await ready()).status).toBe(503);
      expect(server.listening).toBe(false);
      expect(cleanup).not.toHaveBeenCalled();
      finish();
      expect(await inProgress).toBe(200);
      expect(await closing).toBe(true);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    test('cuts requests off after the timeout and still cleans up', async () => {
      const cleanup = jest.fn().mockResolvedValue(undefined);
      expect(await lifecycle.closeGracefully(server, cleanup, 50)).toBe(false);
      expect(await inProgress).toBe('cut off');
      expect(cleanup).toHaveBeenCalledTimes(1);
    });
  });
});
