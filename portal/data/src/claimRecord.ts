import { parseTenantId } from './tenantId.js';

/**
 * Recording what an app host claimed for a tenant: the port and uid. The host is the authority
 * for both. It allocates them under its own lock when it first claims the tenant's slot, and the
 * register holds a copy, written once, after the tenant's onboarding run has finished.
 *
 * The copy is written by one path only (`OwnerDb.recordClaim`), and that path can do three things:
 * fill a port or uid that is empty, find one already equal, or refuse. It cannot create a
 * placement, move one or remove one, and it cannot change a value once recorded: a host that now
 * says something else is for a person to look at, because the tenant's volumes are in question.
 *
 * The shape rules below are the host allocator's own (`branchleft_tenant_entry.py` in
 * branchLeft/shared-infra: ports from 40000 in blocks of four, 250 blocks; uids 30000 to 30999).
 * A report that breaks them did not come from that allocator.
 */

export const CLAIM_PORT_BASE = 40000;
export const CLAIM_PORT_BLOCK_SIZE = 4;
export const CLAIM_PORT_BLOCKS = 250;
export const CLAIM_UID_MIN = 30000;
export const CLAIM_UID_MAX = 30999;

/** The label a recorded claim carries in the register's history. */
export const CLAIM_RECORDER_LABEL = 'provisioning-recorder';

/** Why a claim was refused. Fixed words: a refusal reaches a journal and names no tenant, slot or number. */
export const CLAIM_REFUSALS = [
  /** A field is not the shape the host's allocator makes. */
  'VALUE_INVALID',
  /** The tenant has no register row. */
  'TENANT_UNKNOWN',
  /** The tenant is not a real tenant (a demo slot is placed by its own lifecycle). */
  'TENANT_NOT_REAL',
  /** The register places the tenant nowhere yet; a claim never places it. */
  'TENANT_NOT_PLACED',
  /** The slot's name is not the one the register's placement gives. */
  'SLOT_DIFFERS',
  /** A different port is already recorded. */
  'PORT_DIFFERS',
  /** A different uid is already recorded. */
  'UID_DIFFERS',
  /** Another slot on the same host holds that port or uid. */
  'VALUE_TAKEN',
] as const;
export type ClaimRefusal = (typeof CLAIM_REFUSALS)[number];

export class ClaimRefused extends Error {
  constructor(readonly code: ClaimRefusal) {
    super(`the claim was refused: ${code}`);
    this.name = 'ClaimRefused';
  }
}

export interface ClaimInput {
  readonly tenantId: string;
  /** The slot's name on its host, which the host's own files and the controller's steps are keyed by. */
  readonly slotName: string;
  /** The first of the slot's ports; colour b is one above, the health port two above. */
  readonly port: number;
  readonly uid: number;
}

/** What a recorded claim did. */
export type ClaimOutcome = 'recorded' | 'unchanged';

const SLOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const isClaimPort = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= CLAIM_PORT_BASE &&
  value < CLAIM_PORT_BASE + CLAIM_PORT_BLOCKS * CLAIM_PORT_BLOCK_SIZE &&
  (value - CLAIM_PORT_BASE) % CLAIM_PORT_BLOCK_SIZE === 0;

export const isClaimUid = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= CLAIM_UID_MIN &&
  value <= CLAIM_UID_MAX;

/** Reads a claim strictly; anything else is `VALUE_INVALID`, and the value is never echoed. */
export function parseClaim(input: unknown): ClaimInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ClaimRefused('VALUE_INVALID');
  }
  const raw = input as Record<string, unknown>;
  const keys = Object.keys(raw).sort().join(',');
  if (keys !== 'port,slotName,tenantId,uid') throw new ClaimRefused('VALUE_INVALID');
  const { tenantId, slotName, port, uid } = raw;
  try {
    parseTenantId(tenantId);
  } catch {
    throw new ClaimRefused('VALUE_INVALID');
  }
  if (typeof slotName !== 'string' || !SLOT_NAME.test(slotName)) {
    throw new ClaimRefused('VALUE_INVALID');
  }
  if (!isClaimPort(port) || !isClaimUid(uid)) throw new ClaimRefused('VALUE_INVALID');
  return { tenantId: tenantId as string, slotName, port, uid };
}

/** The columns of a register row the decision reads. */
export interface ClaimRow {
  readonly kind: string;
  readonly host: string | null;
  readonly slot: number | null;
  readonly tenantName: string | null;
  readonly appHostPort: number | null;
  readonly appHostUid: number | null;
}

/**
 * The one tenant onboarded under its own name before slots were named from their placement: the
 * estate's first (demo) tenant, at slot 0. The host knows its slot by this name.
 */
export const ESTATE_FIRST_TENANT_NAME = 'demo-tenant';

/**
 * The names the register's placement gives a slot on its host: `HOST-SLOT`, and, for the estate's
 * first tenant alone (slot 0 and that exact register name), the name it was onboarded under. Slot 0
 * is the estate's own and no customer is ever given it, but the slot is not what is trusted: a
 * tenant of any other name at slot 0 is known by `HOST-0` only.
 */
export function slotNamesOf(row: ClaimRow): readonly string[] {
  if (row.host === null || row.slot === null) return [];
  return [
    `${row.host}-${String(row.slot)}`,
    ...(row.slot === 0 && row.tenantName === ESTATE_FIRST_TENANT_NAME ? [row.tenantName] : []),
  ];
}

export interface ClaimWrite {
  readonly appHostPort?: number;
  readonly appHostUid?: number;
}

/**
 * What the register is to be given, or the refusal. A port or uid that is empty is filled; one that
 * is already equal is left; one that differs refuses the whole claim, so nothing is written.
 * Pure: it reads the row it is given and decides.
 */
export function decideClaim(row: ClaimRow, claim: ClaimInput): ClaimWrite {
  if (row.kind !== 'REAL') throw new ClaimRefused('TENANT_NOT_REAL');
  if (row.host === null || row.slot === null) throw new ClaimRefused('TENANT_NOT_PLACED');
  if (!slotNamesOf(row).includes(claim.slotName)) throw new ClaimRefused('SLOT_DIFFERS');
  if (row.appHostPort !== null && row.appHostPort !== claim.port) {
    throw new ClaimRefused('PORT_DIFFERS');
  }
  if (row.appHostUid !== null && row.appHostUid !== claim.uid) {
    throw new ClaimRefused('UID_DIFFERS');
  }
  return {
    ...(row.appHostPort === null && { appHostPort: claim.port }),
    ...(row.appHostUid === null && { appHostUid: claim.uid }),
  };
}
