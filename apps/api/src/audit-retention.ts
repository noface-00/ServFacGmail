import { prisma } from './prisma.js';
import { positiveIntFromEnv } from './gmail.util.js';

/** Days an `AuditLog` row is kept; older rows are deleted by `purgeOldAuditLogs`. */
export const AUDIT_RETENTION_DAYS = positiveIntFromEnv('AUDIT_RETENTION_DAYS', 90);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Deletes audit rows older than the retention window and returns how many were removed. */
export async function purgeOldAuditLogs(now = new Date(), retentionDays = AUDIT_RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const { count } = await prisma.auditLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
  if (count > 0) console.log(`Purged ${count} audit log rows older than ${retentionDays} days`);
  return count;
}

/** Runs the purge at startup and then daily; failures are logged and never stop the server. */
export function scheduleAuditRetention(): NodeJS.Timeout {
  const run = () => purgeOldAuditLogs().catch((err) => console.error('Failed to purge old audit logs:', err));
  void run();
  const timer = setInterval(run, DAY_MS);
  timer.unref();
  return timer;
}
