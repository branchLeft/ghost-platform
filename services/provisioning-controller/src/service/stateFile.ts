import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { zDemo, zDeparture, zPromotionRequest, zTenant, zTicket } from '../generated/zod.gen.js';
import type { OwnerEntry, StoreState } from './store.js';

/**
 * The service's durable state: one JSON file, replaced whole by a rename after
 * the new content is on disk, so a crash leaves the old file or the new one and
 * never half of one. The approval ledger is written beside it in the shape the
 * controller's executor reads (`FileApprovalLedger`); it is derived from the
 * state, so it is written after the state and a failure to write it never
 * refuses a call, and the next write makes it right.
 */

export const STATE_FILE = 'state.json';
export const APPROVALS_FILE = 'approvals.json';
/**
 * The owners file: each approved Essentials tenant's Ghost owner address, in the shape the
 * controller reads (`FileOwnerAddresses`). Mode 0600, beside the ledger. It is the only place an
 * address is written: never the state, the ledger, a response or a log line.
 */
export const OWNERS_FILE = 'owners.json';

// A request written by an earlier release lacks the fields added since: each reads as none, never as an error.
const zStoredRequest = zPromotionRequest.extend({
  consent: zPromotionRequest.shape.consent.default(null),
  repeat_consents: zPromotionRequest.shape.repeat_consents.default([]),
  earlier_approvals: zPromotionRequest.shape.earlier_approvals.default([]),
  failure: zPromotionRequest.shape.failure.default(null),
  earlier_failures: zPromotionRequest.shape.earlier_failures.default([]),
});

const zState = z.strictObject({
  version: z.literal(1),
  sequence: z.number().int().nonnegative(),
  tenants: z.array(z.strictObject({ tenant: zTenant, demo: zDemo })),
  requests: z.array(zStoredRequest),
  // A state written before tickets existed has none.
  tickets: z.array(zTicket).default([]),
  // A state written before departures existed has none.
  departures: z.array(zDeparture).default([]),
  // A state written before signing existed has none. A signature is public: no secret is kept here.
  approval_signatures: z
    .array(
      z.strictObject({
        request_id: z.string(),
        approval_id: z.string(),
        signature: z.string(),
        live: z.boolean(),
      })
    )
    .default([]),
  // The requests recorded PROMOTED, by request id: written by the store, so read back by it.
  promoted: z.array(z.string().min(1)).optional(),
});

/** Since when the register has had no row for a tenant that holds a ticket (`goneTenants.ts`). */
export const MISSING_FILE = 'missing-tenants.json';

const zMissing = z.strictObject({
  missing: z.array(z.strictObject({ tenant_id: z.uuid(), since: z.iso.datetime() })),
});

export class StateFileError extends Error {
  constructor(
    readonly path: string,
    readonly problem: string
  ) {
    super(`${path} cannot be used: ${problem}.`);
    this.name = 'StateFileError';
  }
}

const zOwners = z.strictObject({
  owners: z.array(z.strictObject({ tenantId: z.string().min(1), address: z.string().min(3) })),
});

const OTHERS = 0o077;

/** The state, or undefined when no file has been written yet. Anything else wrong is an error. */
export function readState(dir: string): StoreState | undefined {
  const path = join(dir, STATE_FILE);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw new StateFileError(path, 'it cannot be opened');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new StateFileError(path, 'it is not a regular file');
    if (info.uid !== process.getuid?.())
      throw new StateFileError(path, 'it belongs to another user');
    if ((info.mode & OTHERS) !== 0) throw new StateFileError(path, 'other users can reach it');
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new StateFileError(path, 'it is not JSON');
    }
    const parsed = zState.safeParse(json);
    if (!parsed.success) throw new StateFileError(path, 'it does not have the shape of the state');
    return parsed.data;
  } finally {
    closeSync(fd);
  }
}

function writeWhole(path: string, text: string): void {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      0o600
    );
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    const directory = openSync(join(path, '..'), constants.O_RDONLY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    // A failed write leaves no temporary file: the old file, or none, is still the one on disk.
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * The missing tenants written down last, or none. A file that cannot be read or is not one reads
 * as none too, and never stops the service: the wait starts afresh, so it can only delete later.
 */
export function readMissing(dir: string): Map<string, number> {
  try {
    const fd = openSync(join(dir, MISSING_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { missing } = zMissing.parse(JSON.parse(readFileSync(fd, 'utf8')));
      return new Map(missing.map((entry) => [entry.tenant_id, Date.parse(entry.since)]));
    } finally {
      closeSync(fd);
    }
  } catch {
    return new Map();
  }
}

/** Writes the missing tenants whole. A failure throws. */
export function writeMissing(dir: string, missing: ReadonlyMap<string, number>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries = [...missing].map(([id, since]) => ({
    tenant_id: id,
    since: new Date(since).toISOString(),
  }));
  writeWhole(join(dir, MISSING_FILE), `${JSON.stringify({ missing: entries })}\n`);
}

/** Writes the state. A failure throws, and the caller refuses the change. */
export function writeState(dir: string, state: StoreState): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeWhole(join(dir, STATE_FILE), `${JSON.stringify(state)}\n`);
}

/**
 * The owner addresses at start: none when no owners file has been written yet, and a refusal to
 * start on any file it cannot trust. A refusal names the file and never an address.
 */
export function readOwners(dir: string): OwnerEntry[] {
  const path = join(dir, OWNERS_FILE);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw new StateFileError(path, 'it cannot be opened');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new StateFileError(path, 'it is not a regular file');
    if (info.uid !== process.getuid?.())
      throw new StateFileError(path, 'it belongs to another user');
    if ((info.mode & OTHERS) !== 0) throw new StateFileError(path, 'other users can reach it');
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new StateFileError(path, 'it is not JSON');
    }
    const parsed = zOwners.safeParse(json);
    if (!parsed.success) throw new StateFileError(path, 'it does not have the owners shape');
    return parsed.data.owners.map((owner) => ({
      tenantId: owner.tenantId,
      address: owner.address,
    }));
  } finally {
    closeSync(fd);
  }
}

/** Writes the owners file whole. A failure throws, and the caller refuses the change. */
export function writeOwners(dir: string, owners: readonly OwnerEntry[]): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body = owners.map((owner) => ({ tenantId: owner.tenantId, address: owner.address }));
  writeWhole(join(dir, OWNERS_FILE), `${JSON.stringify({ owners: body })}\n`);
}

/**
 * The owners file's exact text, or undefined when none has been written. Taken before a change so
 * a failed change can put the file back as it was. A file that cannot be read throws, so the
 * change is refused before anything is written.
 */
export function snapshotOwners(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, OWNERS_FILE), 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Puts the owners file back as snapshotted: its exact text, mode 0600, or no file at all. */
export function restoreOwners(dir: string, snapshot: string | undefined): void {
  const path = join(dir, OWNERS_FILE);
  if (snapshot === undefined) {
    rmSync(path, { force: true });
    return;
  }
  writeWhole(path, snapshot);
}

/** The ledger the controller's executor reads: one entry per approved request and per approved departure. */
export function writeApprovals(dir: string, state: StoreState): void {
  const recorded = [
    ...state.requests.flatMap((request) => (request.approval === null ? [] : [request.approval])),
    ...state.departures.map((departure) => departure.approval),
  ];
  const approvals = recorded.map((approval) => ({
    approvalId: approval.approval_id,
    tenantId: approval.tenant_id,
    approvedAt: approval.approved_at,
    scopes: approval.scopes,
  }));
  writeWhole(join(dir, APPROVALS_FILE), `${JSON.stringify({ approvals })}\n`);
}
