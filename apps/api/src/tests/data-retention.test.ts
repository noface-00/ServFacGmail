import { prisma } from '../prisma.js';
import { purgeOldAuditLogs } from '../audit-retention.js';
import { InvoiceCacheService } from '../invoice-cache.service.js';
import { PARSER_VERSION } from '../scanner.service.js';

jest.mock('../prisma.js', () => ({
  prisma: {
    auditLog: { deleteMany: jest.fn() },
    processedMessage: { findMany: jest.fn(), upsert: jest.fn((args) => args) },
    $transaction: jest.fn(),
  },
}));

const db = prisma as unknown as {
  auditLog: { deleteMany: jest.Mock };
  processedMessage: { findMany: jest.Mock; upsert: jest.Mock };
  $transaction: jest.Mock;
};

describe('purgeOldAuditLogs', () => {
  beforeEach(() => jest.clearAllMocks());

  test('deletes audit rows older than the retention window', async () => {
    db.auditLog.deleteMany.mockResolvedValue({ count: 3 });

    const count = await purgeOldAuditLogs(new Date('2026-12-02T00:00:00.000Z'), 90);

    expect(count).toBe(3);
    expect(db.auditLog.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date('2026-09-03T00:00:00.000Z') } },
    });
  });
});

describe('InvoiceCacheService', () => {
  const service = new InvoiceCacheService();

  beforeEach(() => jest.clearAllMocks());

  test('getMany only returns rows of the current parser version, keyed by messageId', async () => {
    db.processedMessage.findMany.mockResolvedValue([
      { messageId: 'm1', facturas: [{ total: 1 }], fallidas: [], addresses: ['s@x.com'] },
    ]);

    const result = await service.getMany('a@x.com', 'sent', ['m1', 'm2']);

    expect(db.processedMessage.findMany).toHaveBeenCalledWith({
      where: { accountEmail: 'a@x.com', direction: 'sent', parserVersion: PARSER_VERSION, messageId: { in: ['m1', 'm2'] } },
      select: { messageId: true, facturas: true, fallidas: true, addresses: true },
    });
    expect([...result.keys()]).toEqual(['m1']);
    expect(result.get('m1')).toEqual({ facturas: [{ total: 1 }], fallidas: [], addresses: ['s@x.com'] });
  });

  test('getMany skips the query for an empty id list', async () => {
    await expect(service.getMany('a@x.com', 'received', [])).resolves.toEqual(new Map());
    expect(db.processedMessage.findMany).not.toHaveBeenCalled();
  });

  test('saveMany stores a partial message under version 0, which getMany never reads', async () => {
    db.$transaction.mockResolvedValue([]);
    await service.saveMany('a@x.com', 'received', [
      { messageId: 'm1', result: { facturas: [{ total: 1 }], fallidas: [], addresses: ['s@x.com'] }, partial: true },
    ]);
    expect(db.processedMessage.upsert.mock.calls[0][0].update.parserVersion).toBe(0);
  });

  test('saveMany upserts every entry in one transaction', async () => {
    db.$transaction.mockResolvedValue([]);

    await service.saveMany('a@x.com', 'received', [
      { messageId: 'm1', result: { facturas: [], fallidas: [{ messageId: 'm1', error: 'x' }], addresses: ['s@x.com'] } },
    ]);

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.processedMessage.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { accountEmail_direction_messageId: { accountEmail: 'a@x.com', direction: 'received', messageId: 'm1' } },
      create: expect.objectContaining({ accountEmail: 'a@x.com', parserVersion: PARSER_VERSION }),
    }));
  });
});
