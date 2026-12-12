import { FORMAT_VERSION } from './files.js';

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The accounts a work list file names, to bound what the results may record. A file that is not the
 * agreed work list names no account, so every entry of the results is then refused, and none is
 * sent to the database.
 */
export function parseAwaitingAccounts(text: string): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return new Set();
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== FORMAT_VERSION || !Array.isArray(record['awaiting']))
      return new Set();
    const accounts = (record['awaiting'] as unknown[]).flatMap((entry) => {
      const id = (entry as { accountId?: unknown } | null)?.accountId;
      return typeof id === 'string' && ACCOUNT_ID.test(id) ? [id] : [];
    });
    return new Set(accounts);
  } catch {
    return new Set();
  }
}
