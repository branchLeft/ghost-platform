import { readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  hashIdOf,
  leaseRecordFileName,
  MAX_LEASE_RECORD_BYTES,
  parseSlotLeaseRecord,
  validateSlotName,
  type GateSpec,
  type HashId,
  type LeaseId,
  type SlotName,
} from '@branchleft/ghost-platform-render-core';
import { join } from 'node:path';
import { parseArgon2idHash, type Argon2idHash } from './argon2id.js';
import { parseInvitationPublicKey } from './invitation.js';
import type { KeyObject } from 'node:crypto';

/** One gated demo host, as the edge renders it from a descriptor's hostname and gate. */
export interface GatedHost {
  readonly host: string;
  readonly slot: SlotName;
  readonly hash: Argon2idHash;
  /**
   * `hashIdOf(the raw PHC string this hash was parsed from)`. Carried
   * alongside the parsed hash because `login()` must check it against the
   * lease record's own `hashId` *before* deriving against `hash` — see
   * `render-core/src/lease.ts`'s recycle contract.
   */
  readonly hashId: HashId;
  /**
   * This host's own arrival key (its demo's break-glass public key), absent
   * when the entry carries none or it cannot be read. Absent: the arrival
   * route answers as if off for this host; the passphrase still works.
   */
  readonly arrivalKey?: KeyObject;
}

/** The slot's current lease, as read from its lease record. */
export interface CurrentLease {
  readonly lease: LeaseId;
  readonly hashId: HashId;
}

export class SlotsFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlotsFormatError';
  }
}

const HOST_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_SLOTS_BYTES = 256 * 1024;

function parseGate(gate: unknown, where: string): { hash: Argon2idHash; hashId: HashId } {
  if (typeof gate !== 'object' || gate === null) {
    throw new SlotsFormatError(`${where}.gate must be an object.`);
  }
  const spec = gate as GateSpec;
  // A host sent through this service is gated by definition. A `none` gate
  // here is a rendering mistake, and admitting on it would open the host.
  if (spec.kind !== 'passphrase') {
    throw new SlotsFormatError(`${where}.gate must be a passphrase gate.`);
  }
  const keys = Object.keys(spec).sort().join(',');
  if (keys !== 'argon2idHash,kind') {
    throw new SlotsFormatError(`${where}.gate must have exactly kind and argon2idHash.`);
  }
  try {
    // hashIdOf reads the raw PHC string, not the parsed struct: it is the
    // tag `login()` ties against the lease record's own `hashId`, and it
    // must be computed the exact same way the broker computes it when it
    // writes that record (render-core/src/lease.ts).
    return { hash: parseArgon2idHash(spec.argon2idHash), hashId: hashIdOf(spec.argon2idHash) };
  } catch (err) {
    throw new SlotsFormatError(`${where}.gate: ${(err as Error).message}`);
  }
}

/** Receives one line per skipped entry. Never carries a host name, a slot's hash or the passphrase. */
export type SlotsLog = (line: string) => void;

type EntryVerdict =
  | { readonly ok: true; readonly gated: GatedHost }
  | { readonly ok: false; readonly reason: string };

/**
 * Judges one entry on its own. The reasons are fixed labels: they never
 * carry the entry's values, so a skip line cannot leak a name or a hash.
 */
/** The entry's arrival key, or undefined when it is absent or unreadable. One bad key never refuses the entry. */
function arrivalKeyOf(value: unknown): KeyObject | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return parseInvitationPublicKey(value);
  } catch {
    return undefined;
  }
}

function readEntry(entry: unknown): EntryVerdict {
  if (typeof entry !== 'object' || entry === null) return { ok: false, reason: 'not an object' };
  const { host, slot, gate, arrivalPublicKey, ...rest } = entry as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return { ok: false, reason: 'unknown key' };
  if (typeof host !== 'string' || !HOST_PATTERN.test(host)) {
    return { ok: false, reason: 'bad host' };
  }
  let slotName: SlotName;
  try {
    slotName = validateSlotName(slot as string, 'slot');
  } catch {
    return { ok: false, reason: 'bad slot' };
  }
  try {
    const arrivalKey = arrivalKeyOf(arrivalPublicKey);
    return {
      ok: true,
      gated: {
        host,
        slot: slotName,
        ...parseGate(gate, 'gate'),
        ...(arrivalKey === undefined ? {} : { arrivalKey }),
      },
    };
  } catch {
    return { ok: false, reason: 'bad gate' };
  }
}

/**
 * Parses the file. Not JSON, or no slots array, refuses the whole file (it
 * throws). Otherwise each entry stands or falls alone: a malformed entry is
 * skipped, and so is every entry whose host or slot another valid entry
 * also names -- both of a duplicate pair are refused, never one of them.
 * Each skip writes one line to `log`, with no name and no hash in it.
 */
export function parseSlots(text: string, log: SlotsLog = () => {}): ReadonlyMap<string, GatedHost> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SlotsFormatError('slots file is not valid JSON.');
  }
  const root = parsed as { slots?: unknown } | null;
  if (typeof root !== 'object' || root === null || !Array.isArray(root.slots)) {
    throw new SlotsFormatError('slots file must be an object with a "slots" array.');
  }
  const verdicts = root.slots.map((entry: unknown) => readEntry(entry));
  const hostCount = new Map<string, number>();
  const slotCount = new Map<string, number>();
  for (const verdict of verdicts) {
    if (!verdict.ok) continue;
    hostCount.set(verdict.gated.host, (hostCount.get(verdict.gated.host) ?? 0) + 1);
    slotCount.set(verdict.gated.slot, (slotCount.get(verdict.gated.slot) ?? 0) + 1);
  }
  const byHost = new Map<string, GatedHost>();
  verdicts.forEach((verdict, index) => {
    const skip = (reason: string): void => log(`slots entry ${index} skipped: ${reason}`);
    if (!verdict.ok) return skip(verdict.reason);
    const { gated } = verdict;
    if ((hostCount.get(gated.host) ?? 0) > 1) return skip('host named twice');
    if ((slotCount.get(gated.slot) ?? 0) > 1) return skip('slot named twice');
    byHost.set(gated.host, gated);
  });
  return byHost;
}

/**
 * The slots file, read afresh on every call: a recycled slot gets a new
 * passphrase and often a new host, and the previous visitor's hash must stop
 * working the moment the file changes. A parse is reused only while the
 * file's bytes are identical. A file that does not exist names no host, so
 * it yields an empty map; any other read failure throws.
 */
export function createSlotsSource(
  path: string,
  log: SlotsLog = () => {}
): () => Promise<ReadonlyMap<string, GatedHost>> {
  let cached: { text: string; slots: ReadonlyMap<string, GatedHost> } | undefined;
  return async () => {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return new Map<string, GatedHost>();
      throw err;
    }
    if (text.length > MAX_SLOTS_BYTES) throw new SlotsFormatError('slots file is too large.');
    if (cached?.text !== text) cached = { text, slots: parseSlots(text, log) };
    return cached.slots;
  };
}

/**
 * Reads the slot's current lease from the broker's lease record. Any failure
 * -- a missing record, a symlink, an unreadable or malformed file -- is
 * thrown, and every caller treats a throw as "no current lease": a slot that
 * cannot prove who holds it admits nobody.
 */
export function createLeaseReader(dir: string): (slot: SlotName) => Promise<CurrentLease> {
  return async (slot) => {
    // O_NOFOLLOW: the record is written by the broker in place; a symlink
    // where a record should be is not a record.
    const handle = await open(
      join(dir, leaseRecordFileName(slot)),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      const buffer = Buffer.alloc(MAX_LEASE_RECORD_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const record = parseSlotLeaseRecord(buffer.subarray(0, bytesRead).toString('utf8'), slot);
      return { lease: record.lease, hashId: record.hashId };
    } finally {
      await handle.close();
    }
  };
}
