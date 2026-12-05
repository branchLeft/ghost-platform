import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  leaseRecordFileName,
  parseSlotLeaseRecord,
  type LeaseId,
  type SlotName,
} from '@branchleft/ghost-platform-render-core';
import type { LeaseStoreConfig } from './leaseStore.js';

/**
 * What a recycle must still clean up once the slot is wiped, captured before
 * the lease record is removed (afterwards nothing on disk names it). Carried
 * in the slot's state until the slot is `free`, so a recycle that failed
 * part-way and is retried still knows which lease's mail to purge. See
 * recycle.md.
 */
export interface RetiringLease {
  readonly lease: LeaseId;
}

/**
 * The one recycle residue the broker removes itself: the lease's unsent mail.
 * The spool belongs to `mailgun-shim` on demo1, reached through the wrapper's
 * `purge-lease` verb. It is idempotent, and it rejects rather than resolve
 * when it cannot be sure the mail is gone, because `/reset` only ends `free`
 * after it has resolved. Retiring the hostname in the register is not here:
 * the register is on ops1, and the caller there retires it. See recycle.md.
 */
export interface RecycleEffects {
  /** Removes the lease's unsent mail and nothing else's. */
  purgeUnsentMail(lease: LeaseId): Promise<void>;
}

/**
 * The production effect: the wrapper's `purge-lease` for the lease, nothing
 * else. A rejection propagates, so the slot is never marked `free` with the
 * lease's mail still in the spool.
 */
export function wrapperRecycleEffects(wrapper: {
  purgeLease(lease: string): Promise<void>;
}): RecycleEffects {
  return {
    purgeUnsentMail: (lease) => wrapper.purgeLease(lease),
  };
}

/**
 * The lease the slot holds now, or `null` when it holds none (never
 * reconciled, or already cleared). A lease record that exists but cannot be
 * read throws: the lease it names is unknown, so its mail could not be purged.
 */
export async function readRetiringLease(
  config: Pick<LeaseStoreConfig, 'leaseDir'>,
  slot: SlotName
): Promise<RetiringLease | null> {
  let text: string;
  try {
    text = await readFile(join(config.leaseDir, leaseRecordFileName(slot)), 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
  const record = parseSlotLeaseRecord(text, slot);
  return { lease: record.lease };
}
