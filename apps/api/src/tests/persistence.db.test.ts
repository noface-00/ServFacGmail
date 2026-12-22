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
