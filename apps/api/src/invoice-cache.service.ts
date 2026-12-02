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
      select: { messageId: true, facturas: true, fallidas: true },
    });
    for (const row of rows) {
      result.set(row.messageId, {
        facturas: row.facturas as unknown as ProcessedMessageResult['facturas'],
        fallidas: row.fallidas as unknown as ProcessedMessageResult['fallidas'],
      });
    }
    return result;
  }

  public async saveMany(
    accountEmail: string,
    direction: ScanDirection,
    entries: { messageId: string; result: ProcessedMessageResult }[],
  ): Promise<void> {
    if (entries.length === 0) return;
    // Rows from an older parser version are replaced, so upsert instead of createMany.
    await prisma.$transaction(
      entries.map(({ messageId, result }) => {
        const data = {
          parserVersion: PARSER_VERSION,
          facturas: result.facturas as unknown as Prisma.InputJsonValue,
          fallidas: result.fallidas as unknown as Prisma.InputJsonValue,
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
}
