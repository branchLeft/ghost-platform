import {
  PlacementTakenError,
  TenantNameTakenError,
  normaliseTenantName,
  parsePlacement,
  parseTenantId,
  parseTenantKind,
  type OwnerDb,
  type TenantKind,
  type TenantPlacement,
} from 'ghost-platform-portal-data/owner';

/**
 * Puts one tenant in the portal's register, and places it, as the owner role: the program the
 * console container runs once its stack is healthy, with a committed entry on standard input.
 *
 * It exists because nothing else writes the register: the demo tenant's entry is a file the
 * provisioning controller reads, so the register has no row for it, and the approval the owner
 * gave it cannot be recorded (the approval table's foreign key names the register row).
 *
 * Safe to repeat. A tenant already registered exactly as the entry says, and already placed there,
 * is left alone and nothing is written. An entry that differs from what the register holds is
 * refused and nothing is changed: the register is never edited through this program, so it cannot
 * move a running tenant. A run that stopped after the row and before its placement is finished by
 * the next run.
 *
 * Every refusal is a fixed code. No name, id or host is echoed: a refusal's text goes to a journal.
 */

/** Why an entry was refused. Fixed words only. */
export const REFUSAL_CODES = [
  /** The text is not an entry of the shape below. */
  'ENTRY_INVALID',
  /** The tenant is registered, with a different kind, name or identity organisation. */
  'ENTRY_DIFFERS',
  /** Another tenant holds the name. */
  'NAME_TAKEN',
  /** Another tenant holds the identity organisation. */
  'ORGANISATION_TAKEN',
  /** The tenant is registered and placed elsewhere. */
  'PLACEMENT_DIFFERS',
  /** Another tenant holds the host and slot. */
  'PLACEMENT_TAKEN',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export class RegisterRefused extends Error {
  constructor(readonly code: RefusalCode) {
    super(`the entry was refused: ${code}`);
    this.name = 'RegisterRefused';
  }
}

/** One tenant's register entry. Every field is required: nothing is defaulted. */
export interface RegisterEntry {
  readonly tenantId: string;
  /** Normalised the way a customer's sign-up name is. */
  readonly name: string;
  readonly kind: TenantKind;
  /**
   * The identity organisation the register row names. It is unique. A tenant no login may reach
   * is given a value that is not an identity provider's id.
   */
  readonly identityOrgId: string;
  readonly placement: {
    readonly ring: NonNullable<TenantPlacement['ring']>;
    readonly host: string;
    readonly slot: number;
  };
}

/** The most an entry may be: one is a few hundred bytes. */
export const MAX_ENTRY_BYTES = 4096;

const IDENTITY_ORG = /^[A-Za-z0-9:_.-]{1,128}$/;
const KEYS = ['tenantId', 'name', 'kind', 'identityOrgId', 'ring', 'host', 'slot'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads an entry from its JSON text, strictly: a missing, extra or malformed field is refused. */
export function parseRegisterEntry(text: string): RegisterEntry {
  if (Buffer.byteLength(text, 'utf8') > MAX_ENTRY_BYTES) throw new RegisterRefused('ENTRY_INVALID');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RegisterRefused('ENTRY_INVALID');
  }
  if (!isRecord(raw)) throw new RegisterRefused('ENTRY_INVALID');
  const present = Object.keys(raw).sort();
  if (present.join(',') !== [...KEYS].sort().join(',')) throw new RegisterRefused('ENTRY_INVALID');
  try {
    const identityOrgId = raw['identityOrgId'];
    if (typeof identityOrgId !== 'string' || !IDENTITY_ORG.test(identityOrgId)) {
      throw new RegisterRefused('ENTRY_INVALID');
    }
    const placement = parsePlacement({
      ring: raw['ring'] as TenantPlacement['ring'],
      host: raw['host'] as string,
      slot: raw['slot'] as number,
    });
    if (placement.ring === null || placement.host === null || placement.slot === null) {
      throw new RegisterRefused('ENTRY_INVALID');
    }
    return {
      tenantId: parseTenantId(raw['tenantId']),
      name: normaliseTenantName(raw['name']),
      kind: parseTenantKind(raw['kind']),
      identityOrgId,
      placement: { ring: placement.ring, host: placement.host, slot: placement.slot },
    };
  } catch (error) {
    if (error instanceof RegisterRefused) throw error;
    // Every other failure here is one of the parsers refusing a field; none carries the value.
    throw new RegisterRefused('ENTRY_INVALID');
  }
}

/** The part of the owner role this program uses. */
export type RegisterWriter = Pick<
  OwnerDb,
  'registrationOf' | 'listTenants' | 'registerTenant' | 'settingsOf' | 'setPlacement'
>;

/** What one run did to the register. */
export type RegisterOutcome = 'created' | 'placed' | 'unchanged';

/** The label the register's history records these changes under. */
export const CHANGED_BY = 'register-entry';

/** Registers and places one tenant; see the module comment. */
export async function registerEntry(
  owner: RegisterWriter,
  entry: RegisterEntry
): Promise<RegisterOutcome> {
  let created = false;
  let row = await owner.registrationOf(entry.tenantId);
  if (row === null) {
    const holders = await owner.listTenants();
    if (holders.some((held) => held.zitadelOrgId === entry.identityOrgId)) {
      throw new RegisterRefused('ORGANISATION_TAKEN');
    }
    try {
      await owner.registerTenant({
        tenantId: entry.tenantId,
        zitadelOrgId: entry.identityOrgId,
        kind: entry.kind,
        tenantName: entry.name,
      });
      created = true;
    } catch (error) {
      // A run that raced this one may have written the row: read it again before refusing.
      row = await owner.registrationOf(entry.tenantId);
      if (row === null) {
        if (error instanceof TenantNameTakenError) throw new RegisterRefused('NAME_TAKEN');
        throw error;
      }
    }
    if (created) row = await owner.registrationOf(entry.tenantId);
  }
  if (
    row === null ||
    row.zitadelOrgId !== entry.identityOrgId ||
    row.kind !== entry.kind ||
    row.tenantName !== entry.name
  ) {
    throw new RegisterRefused('ENTRY_DIFFERS');
  }

  const settings = await owner.settingsOf(entry.tenantId);
  if (settings === null) throw new Error('the register row vanished');
  const have = settings.placement;
  const unplaced = have.ring === null && have.host === null && have.slot === null;
  const same =
    have.ring === entry.placement.ring &&
    have.host === entry.placement.host &&
    have.slot === entry.placement.slot;
  if (same) return created ? 'created' : 'unchanged';
  if (!unplaced) throw new RegisterRefused('PLACEMENT_DIFFERS');
  try {
    await owner.setPlacement(entry.tenantId, entry.placement, CHANGED_BY);
  } catch (error) {
    if (error instanceof PlacementTakenError) throw new RegisterRefused('PLACEMENT_TAKEN');
    throw error;
  }
  return created ? 'created' : 'placed';
}

/**
 * One whole run: the entry's text in, one line out, and an exit code (0 when the register holds the
 * entry, 1 otherwise). The unexpected error is reported by its name alone: its message can carry
 * connection details.
 */
export async function runRegister(
  text: string,
  owner: RegisterWriter,
  log: (line: string) => void
): Promise<number> {
  try {
    const outcome = await registerEntry(owner, parseRegisterEntry(text));
    log(`register: ${outcome}`);
    return 0;
  } catch (error) {
    if (error instanceof RegisterRefused) {
      log(`register: refused ${error.code}`);
    } else {
      log(`register: failed ${error instanceof Error ? error.name : typeof error}`);
    }
    return 1;
  }
}
