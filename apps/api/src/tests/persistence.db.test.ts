/**
 * Runs against a real PostgreSQL (the mocks accept queries that Prisma or the database reject).
 * Needs TEST_DATABASE_URL with the migrations applied; skipped without it. It only touches its own rows.
 */
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url; // before prisma.ts loads, so it never uses the .env database
process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

import type { AccountsService as Accounts } from '../accounts.service.js';
import type { InvoiceCacheService as Cache } from '../invoice-cache.service.js';

(url ? describe : describe.skip)('Persistence on PostgreSQL', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { prisma } = url ? require('../prisma.js') : ({} as any);
  const { encrypt } = require('../crypto.util.js');
  const A = 'db-a@example.invalid';
  const B = 'db-b@example.invalid';
  let accounts: Accounts;
  let cache: Cache;

  const clean = async () => {
    await prisma.apiKey.deleteMany({ where: { keyHash: { startsWith: 'db-test-' } } });
    await prisma.gmailAccount.deleteMany({ where: { email: { in: [A, B] } } });
  };
  const createAccount = (email: string) =>
    prisma.gmailAccount.create({ data: { email, accessTokenEnc: encrypt('access'), refreshTokenEnc: encrypt('refresh') } });
  const createKey = (name: string, allowedAccounts: string[]) =>
    prisma.apiKey.create({ data: { name, keyHash: `db-test-${name}`, keyPrefix: 'sfg_', allowedAccounts } });
  const readKey = async (name: string) => {
    const key = await prisma.apiKey.findUnique({ where: { keyHash: `db-test-${name}` } });
    return { accounts: key.allowedAccounts, revoked: key.revokedAt !== null };
  };

  beforeEach(async () => {
    await clean();
    accounts = new (require('../accounts.service.js').AccountsService)();
    cache = new (require('../invoice-cache.service.js').InvoiceCacheService)();
    // Never call Google from the tests.
    jest.spyOn(accounts as any, 'revokeAtGoogle').mockResolvedValue(true);
  });
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  test('disconnecting removes the account from the keys and never leaves one open to all accounts', async () => {
    await createAccount(A);
    await createAccount(B);
    await createKey('only-a', ['DB-A@example.invalid']);
    await createKey('both', [A, B]);
    await createKey('only-b', [B]);
    await createKey('all', []);

    await accounts.deleteAccount(A);

    expect(await readKey('only-a')).toEqual({ accounts: [], revoked: true });
    expect(await readKey('both')).toEqual({ accounts: [B], revoked: false });
    expect(await readKey('only-b')).toEqual({ accounts: [B], revoked: false });
    expect(await readKey('all')).toEqual({ accounts: [], revoked: false });
  });

  test('two accounts disconnected at once leave no access behind', async () => {
    await createAccount(A);
    await createAccount(B);
    await createKey('both', [A, B]);
    await Promise.all([accounts.deleteAccount(A), accounts.deleteAccount(B)]);
    expect(await readKey('both')).toEqual({ accounts: [], revoked: true });
  });

  describe('reconnecting an account', () => {
    const { google } = require('googleapis');
    const { decrypt } = require('../crypto.util.js');
    const { signState } = require('../oauth-state.js');
    const stored = async () => {
      const row = await prisma.gmailAccount.findUnique({ where: { email: A } });
      return [decrypt(row.accessTokenEnc), decrypt(row.refreshTokenEnc)];
    };
    /** Google's callback, returning these tokens. */
    const connect = (tokens: object) => {
      jest.spyOn(google.auth.OAuth2.prototype, 'getToken').mockImplementation(async () => ({ tokens }));
      jest.spyOn(google, 'gmail').mockReturnValue({ users: { getProfile: async () => ({ data: { emailAddress: A } }) } } as any);
      return accounts.handleCallback('code', signState());
    };
    /** Emits the events and waits until their writes have really finished. */
    const emitTokens = async (client: any, ...events: object[]) => {
      const update = jest.spyOn(prisma.gmailAccount, 'updateMany');
      const expected = update.mock.calls.length + events.length;
      for (const event of events) {
        client.emit('tokens', event);
        (event as any).refresh_token = 'refresh'; // google-auth-library does this right after emitting
      }
      for (let i = 0; i < 800 && update.mock.calls.length < expected; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.all(update.mock.results.map((result) => result.value));
    };
    afterEach(() => jest.restoreAllMocks());

    test('keeps the stored refresh token when Google sends only an access token', async () => {
      await createAccount(A);
      await connect({ access_token: 'new-access' });
      expect(await stored()).toEqual(['new-access', 'refresh']);
    });

    test('a scan started before the reconnection cannot overwrite the new tokens', async () => {
      await createAccount(A);
      const oldClient = await accounts.getAuthorizedClient(A);
      await connect({ access_token: 'new-access', refresh_token: 'new-refresh' });
      await emitTokens(oldClient, { access_token: 'stale-access', refresh_token: 'stale-refresh' });
      expect(await stored()).toEqual(['new-access', 'new-refresh']);
    });

    test('a client keeps saving its refreshes, also after Google rotates the refresh token', async () => {
      await createAccount(A);
      const client = await accounts.getAuthorizedClient(A);
      await emitTokens(client, { access_token: 'a2' }, { access_token: 'a3', refresh_token: 'r2' });
      await emitTokens(client, { access_token: 'a4', refresh_token: 'r3' });
      expect(await stored()).toEqual(['a4', 'r3']);
    });
  });

  test('scanned invoices: cache, download permission, partial messages and cascade delete', async () => {
    await createAccount(A);
    const result = (facturas: object[]) => ({ facturas, fallidas: [], addresses: ['s@x.com'] });
    await cache.saveMany(A, 'received', [
      { messageId: 'with', result: result([{ total: 1 }]) },
      { messageId: 'without', result: result([]) },
      { messageId: 'partial', result: result([{ total: 1 }]), partial: true },
    ]);

    expect(await cache.hasInvoice(A, 'with')).toBe(true);
    expect(await cache.hasInvoice(A, 'partial')).toBe(true);
    expect(await cache.hasInvoice(A, 'without')).toBe(false);
    expect(await cache.hasInvoice(B, 'with')).toBe(false);
    const cached = await cache.getMany(A, 'received', ['with', 'without', 'partial']);
    expect([...cached.keys()].sort()).toEqual(['with', 'without']);
    expect(cached.get('with')).toEqual(result([{ total: 1 }]));

    await accounts.deleteAccount(A);
    expect(await prisma.processedMessage.count({ where: { accountEmail: A } })).toBe(0);
  });
});
