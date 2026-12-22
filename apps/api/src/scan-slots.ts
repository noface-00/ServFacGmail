import { positiveIntFromEnv } from './gmail.util.js';

/** Each scan downloads and parses up to SCAN_CONCURRENCY messages at once, so scans are bounded too. */
export const MAX_ACTIVE_SCANS = positiveIntFromEnv('MAX_ACTIVE_SCANS', 4);
export const MAX_ACTIVE_SCANS_PER_ACCOUNT = positiveIntFromEnv('MAX_ACTIVE_SCANS_PER_ACCOUNT', 2);

export class TooManyScansError extends Error {
  constructor() {
    super('Too many scans in progress');
    this.name = 'TooManyScansError';
  }
}

// shortcut: counts scans of this process only, move it to the database when there is more than one replica.
let active = 0;
const activeByAccount = new Map<string, number>();

/** Runs `scan` if there is a free slot for the process and the account; otherwise throws `TooManyScansError`. */
export async function withScanSlot<T>(accountEmail: string, scan: () => Promise<T>): Promise<T> {
  const ofAccount = activeByAccount.get(accountEmail) ?? 0;
  if (active >= MAX_ACTIVE_SCANS || ofAccount >= MAX_ACTIVE_SCANS_PER_ACCOUNT) throw new TooManyScansError();
  active++;
  activeByAccount.set(accountEmail, ofAccount + 1);
  try {
    return await scan();
  } finally {
    active--;
    const left = activeByAccount.get(accountEmail)! - 1;
    if (left > 0) activeByAccount.set(accountEmail, left);
    else activeByAccount.delete(accountEmail);
  }
}
