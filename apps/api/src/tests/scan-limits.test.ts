import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';

// Read when the modules load, so set them before loading the app.
process.env.MAX_ACTIVE_SCANS = '3';
process.env.MAX_ACTIVE_SCANS_PER_ACCOUNT = '2';
process.env.RATE_LIMIT_SCAN = '1000';
process.env.SERVICE_API_KEY = 'master-key';

const mockMessagesList = jest.fn();
const mockMessagesGet = jest.fn();
const mockAuditCreate = jest.fn();
const mockVerifyKey = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn() },
    gmail: () => ({
      users: { messages: { list: mockMessagesList, get: mockMessagesGet, attachments: { get: jest.fn() } } },
    }),
  },
}));
jest.mock('../prisma.js', () => ({
  prisma: {
    auditLog: { create: (...args: any[]) => mockAuditCreate(...args) },
    processedMessage: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock('../api-keys.service.js', () => ({
  ...jest.requireActual('../api-keys.service.js'),
  ApiKeysService: jest.fn().mockImplementation(() => ({ verifyKey: (...args: any[]) => mockVerifyKey(...args) })),
}));
jest.mock('../accounts.service.js', () => ({
  ...jest.requireActual('../accounts.service.js'),
  AccountsService: jest.fn().mockImplementation(() => ({ getAuthorizedClient: jest.fn().mockResolvedValue({}) })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const app = require('../index.js').default;

const until = async (condition: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 4000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const body = (accountEmail: string) => ({ accountEmail, sinceDate: '2026-06-01', supplierEmails: ['p@x.com'] });
const empty = { data: { messages: [] } };

describe('Active scan limits', () => {
  let server: http.Server;
  let release: () => void;

  const scan = (account: string) => request(server).post('/scan').set('x-api-key', 'master-key').send(body(account)).then((r) => r);

  beforeEach((done) => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    [mockMessagesList, mockMessagesGet, mockAuditCreate].forEach((mock) => mock.mockReset());
    mockAuditCreate.mockResolvedValue({});
    // Gmail does not answer until the test releases it.
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockMessagesList.mockImplementation(() => gate.then(() => empty));
    server = app.listen(0, done);
  });
  afterEach((done) => {
    release();
    jest.restoreAllMocks();
    server.close(done);
  });

  test('of 30 simultaneous scans only the allowed ones run; the rest get 429 and the slots are freed', async () => {
    const settled: number[] = [];
    const scans = Array.from({ length: 30 }, (_, i) =>
      scan(`c${i}@empresa.com`).then((r) => { settled.push(r.status); return r; }));
    await until(() => settled.length === 27);
    expect(settled.every((status) => status === 429)).toBe(true);
    expect(mockMessagesList).toHaveBeenCalledTimes(3);
    release();

    const responses = await Promise.all(scans);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(3);
    const rejected = responses.find((r) => r.status === 429)!;
    expect(rejected.body).toEqual({ userMessage: expect.any(String), technicalError: 'Too many scans in progress' });
    expect(rejected.headers['retry-after']).toBe('15');
    expect((await scan('c0@empresa.com')).status).toBe(200);
  });

  test('one account cannot take every slot', async () => {
    const scans = [scan('a@empresa.com'), scan('a@empresa.com')];
    await until(() => mockMessagesList.mock.calls.length === 2);
    expect((await scan('A@empresa.com')).status).toBe(429);
    const other = scan('b@empresa.com');
    await until(() => mockMessagesList.mock.calls.length === 3);
    release();
    expect((await Promise.all([...scans, other])).map((r) => r.status)).toEqual([200, 200, 200]);
  });

  test('a failed scan frees its slot', async () => {
    mockMessagesList.mockRejectedValue(Object.assign(new Error('bad request'), { response: { status: 400 } }));
    for (let i = 0; i < 4; i++) expect((await scan('a@empresa.com')).status).toBe(500);
  });

  test('a client that leaves while its key is being checked starts no scan and is audited', async () => {
    let verified: (key: object) => void = () => {};
    mockVerifyKey.mockImplementation(() => new Promise((resolve) => { verified = resolve; }));
    const client = http.request({
      port: (server.address() as AddressInfo).port, path: '/scan', method: 'POST',
      headers: { 'x-api-key': 'sfg_key', 'content-type': 'application/json' },
    });
    client.on('error', () => {});
    client.end(JSON.stringify(body('a@empresa.com')));
    await until(() => mockVerifyKey.mock.calls.length > 0);
    client.destroy();
    await until(() => new Promise<boolean>((resolve) => server.getConnections((_err, count) => resolve(count === 0))));
    verified({ id: 'key-1', name: 'x', allowedAccounts: [] });
    await until(() => mockAuditCreate.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    expect(mockAuditCreate.mock.calls[0][0].data.statusCode).toBe(499);
    expect(mockMessagesList).not.toHaveBeenCalled();
  });

  test('when the client disconnects, the scan stops calling Gmail, frees the slot and is audited as 499', async () => {
    release();
    mockMessagesList.mockResolvedValue({ data: { messages: Array.from({ length: 50 }, (_, i) => ({ id: `m${i}` })) } });
    let answer: () => void = () => {};
    const pending = new Promise<void>((resolve) => { answer = resolve; });
    // Retryable: without the cancellation each message would be requested again.
    mockMessagesGet.mockImplementation(() => pending.then(() => { throw Object.assign(new Error('busy'), { response: { status: 503 } }); }));

    const client = http.request({
      port: (server.address() as AddressInfo).port, path: '/scan', method: 'POST',
      headers: { 'x-api-key': 'master-key', 'content-type': 'application/json' },
    });
    client.on('error', () => {});
    client.end(JSON.stringify(body('a@empresa.com')));
    await until(() => mockMessagesGet.mock.calls.length > 0);
    const started = mockMessagesGet.mock.calls.length;
    client.destroy();
    await until(() => mockAuditCreate.mock.calls.length > 0);
    expect(mockAuditCreate.mock.calls[0][0].data).toMatchObject({ action: 'POST /scan', statusCode: 499 });

    answer();
    // Longer than the first retry delay (at most 500 ms).
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(mockMessagesGet).toHaveBeenCalledTimes(started);

    mockMessagesList.mockResolvedValue(empty);
    const next = await Promise.all([scan('a@empresa.com'), scan('a@empresa.com')]);
    expect(next.map((r) => r.status)).toEqual([200, 200]);
  });
});
