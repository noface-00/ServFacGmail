import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import {
  PARSER_VERSION,
  type InvoiceCache,
  type ProcessedMessageResult,
  type ScanDirection,
} from './scanner.service.js';

/**
 * PostgreSQL-backed cache of already scanned Gmail messages (`ProcessedMessage`). A rescan only
 * downloads and parses messages that are not here yet, or that were read by an older parser.
 */
export class InvoiceCacheService implements InvoiceCache {
  public async getMany(
    accountEmail: string,
    direction: ScanDirection,
    messageIds: string[],
  ): Promise<Map<string, ProcessedMessageResult>> {
    const result = new Map<string, ProcessedMessageResult>();
    if (messageIds.length === 0) return result;

    const rows = await prisma.processedMessage.findMany({
      where: { accountEmail, direction, parserVersion: PARSER_VERSION, messageId: { in: messageIds } },
      select: { messageId: true, facturas: true, fallidas: true, addresses: true },
    });
    for (const row of rows) {
      result.set(row.messageId, {
        facturas: row.facturas as unknown as ProcessedMessageResult['facturas'],
        fallidas: row.fallidas as unknown as ProcessedMessageResult['fallidas'],
        addresses: row.addresses,
      });
    }
    return result;
  }

  public async saveMany(
    accountEmail: string,
    direction: ScanDirection,
    entries: { messageId: string; result: ProcessedMessageResult; partial?: true }[],
  ): Promise<void> {
    if (entries.length === 0) return;
    // Rows from an older parser version are replaced, so upsert instead of createMany.
    await prisma.$transaction(
      entries.map(({ messageId, result, partial }) => {
        const data = {
          // Version 0 is never read back by getMany, so a partial message is scanned again.
          parserVersion: partial ? 0 : PARSER_VERSION,
          facturas: result.facturas as unknown as Prisma.InputJsonValue,
          fallidas: result.fallidas as unknown as Prisma.InputJsonValue,
          addresses: result.addresses,
          processedAt: new Date(),
        };
        return prisma.processedMessage.upsert({
          where: { accountEmail_direction_messageId: { accountEmail, direction, messageId } },
          create: { accountEmail, direction, messageId, ...data },
          update: data,
        });
      }),
    );
  }

  /** True when a scan of this account (with any parser version) found an invoice in the message. */
  public async hasInvoice(accountEmail: string, messageId: string): Promise<boolean> {
    const row = await prisma.processedMessage.findFirst({
      where: { accountEmail, messageId, facturas: { not: [] } },
      select: { messageId: true },
    });
    return row !== null;
  }
}
