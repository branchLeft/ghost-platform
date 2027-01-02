import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  hashIdOf,
  leaseRecordFileName,
  parseSlotLeaseRecord,
  type HashId,
  type LeaseId,
  type SlotLeaseRecord,
  type SlotName,
} from '@branchleft/ghost-platform-render-core';
import { removeFileIfPresent, writeFileAtomic } from './atomicFile.js';
import { generateLeaseId } from './ulid.js';
import { removeSlotEntry, upsertSlotEntry, type SlotsFileEntry } from './slotsFile.js';
import type { TenantDescriptor } from '@branchleft/ghost-platform-render-core';

/**
 * A lease record is group-readable (0640), like the slots file: the demo gate
 * reads both, running with the broker's group as a supplementary group and
 * nothing else of the broker's (demo-host/provision/demo_gate.md).
 */
export const LEASE_RECORD_MODE = 0o640;

/**
 * The arrival key a slot's entry carries for `descriptor`: its break-glass
 * public key when break-glass is enabled, nothing when it is disabled.
 */
export function arrivalPublicKeyOf(
  descriptor: Pick<TenantDescriptor, 'breakGlass'>
): string | undefined {
  return descriptor.breakGlass.kind === 'enabled' ? descriptor.breakGlass.publicKey : undefined;
}

export interface LeaseStoreConfig {
  readonly slotsPath: string;
  readonly leaseDir: string;
  readonly nowMs: () => number;
  readonly randomBytes?: (n: number) => Buffer;
}

/**
 * The recycle contract this story was told to honour verbatim
 * (the owner's words in the private tracker, mirrored in `render-core/src/lease.ts`):
 * every recycle replaces the slot's hash, and the lease record it writes
 * must carry `hashIdOf` of that same hash, computed the one way
 * `render-core` defines it -- never re-derived. Both writes happen here,
 * hash first (good practice per LLD-2 §02) then the lease record, but nothing
 * downstream is allowed to depend on that order: `hashId` is the only tie
 * the gate trusts.
 */
export async function writeLeaseAndHash(
  config: LeaseStoreConfig,
  host: string,
  slot: SlotName,
  argon2idHash: string,
  options: {
    /**
     * Reuse the slot's current lease id when its record is already tied to
     * this exact hash. For a same-tenancy colour swap only: a recycle must
     * always mint a new lease, which is what evicts the previous visitor.
     */
    readonly keepTiedLease?: boolean;
    /** The slot's arrival key for its descriptor; see `arrivalPublicKeyOf`. */
    readonly arrivalPublicKey?: string;
  } = {}
): Promise<{ readonly lease: LeaseId; readonly hashId: HashId }> {
  const hashId = hashIdOf(argon2idHash);
  const entry: SlotsFileEntry = {
    host,
    slot,
    gate: { kind: 'passphrase', argon2idHash },
    ...(options.arrivalPublicKey === undefined
      ? {}
      : { arrivalPublicKey: options.arrivalPublicKey }),
  };
  await upsertSlotEntry(config.slotsPath, entry);

  const kept = options.keepTiedLease ? await tiedLeaseOf(config.leaseDir, slot, hashId) : null;
  const lease = kept ?? generateLeaseId(config.nowMs(), config.randomBytes);
  const record: SlotLeaseRecord = { slot, lease, hashId };
  await writeFileAtomic(
    join(config.leaseDir, leaseRecordFileName(slot)),
    JSON.stringify(record),
    LEASE_RECORD_MODE
  );

  return { lease, hashId };
}

/** Any unreadable or malformed record reads as "no lease to keep", so the caller mints one. */
async function tiedLeaseOf(dir: string, slot: SlotName, hashId: HashId): Promise<LeaseId | null> {
  try {
    const text = await readFile(join(dir, leaseRecordFileName(slot)), 'utf8');
    const record = parseSlotLeaseRecord(text, slot);
    return record.hashId === hashId ? record.lease : null;
  } catch {
    return null;
  }
}

/**
 * Removes both files outright rather than writing either one "cleared":
 * an absent hash and an absent lease record both already read as "no
 * current lease" everywhere they are read (`services/demo-gate`'s
 * `login()` treats a missing lease exactly like an untied one), so there is
 * no clean-slate value worth writing that absence does not already mean.
 */
export async function clearLeaseAndHash(
  config: Pick<LeaseStoreConfig, 'slotsPath' | 'leaseDir'>,
  slot: SlotName
): Promise<void> {
  await removeSlotEntry(config.slotsPath, slot);
  await removeFileIfPresent(join(config.leaseDir, leaseRecordFileName(slot)));
}
