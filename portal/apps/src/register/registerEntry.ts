import { NO_SIGN_IN_ORG_PREFIX } from 'ghost-platform-portal-data/tenant';
import {
  EntryRefusedError,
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
 * console container runs with a committed entry on standard input. Safe to repeat; an entry that
 * differs from the register is refused and nothing changes. Every refusal is a fixed code, never a
 * name, id or host. Rules: `portal/apps/README.md`, "The register entry program".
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
  /** The host already holds as many tenants as the estate allows. */
  'PLACEMENT_FULL',
  /** The tenant has left the estate and is not placed again. */
  'TENANT_LEFT',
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
  /** The site's title, in the customer's words. Required: no entry is titled with its slug. */
  readonly publicationName: string;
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

/**
 * This program registers only tenants that can never sign in: the organisation is the portal's
 * no-sign-in mark, in its exact spelling, then a name. Any other spelling (`None:x`) is refused
 * here, where it would otherwise be read as an ordinary organisation.
 */
const NO_SIGN_IN_NAME = /^[A-Za-z0-9_.-]{1,120}$/;

const isNoSignInOrg = (value: string): boolean =>
  value.startsWith(NO_SIGN_IN_ORG_PREFIX) &&
  NO_SIGN_IN_NAME.test(value.slice(NO_SIGN_IN_ORG_PREFIX.length));

const KEYS = [
  'tenantId',
  'name',
  'publicationName',
  'kind',
  'identityOrgId',
  'ring',
  'host',
  'slot',
] as const;

/** A field that must be text. Anything else is refused by name, never by value. */
function requiredString(value: unknown): string {
  if (typeof value !== 'string') throw new RegisterRefused('ENTRY_INVALID');
  return value;
}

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
    if (typeof identityOrgId !== 'string' || !isNoSignInOrg(identityOrgId)) {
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
      // The title is required. The data layer checks its words; here it must at least be a string.
      publicationName: requiredString(raw['publicationName']),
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
export type RegisterWriter = Pick<OwnerDb, 'registerAndPlace'>;

/** What one run did to the register. */
export type RegisterOutcome = 'created' | 'placed' | 'unchanged';

/** The label the register's history records these changes under. */
export const CHANGED_BY = 'register-entry';

/** Registers and places one tenant; see the module comment. */
export async function registerEntry(
  owner: RegisterWriter,
  entry: RegisterEntry,
  perHostLimit?: number
): Promise<RegisterOutcome> {
  try {
    return await owner.registerAndPlace(
      {
        tenantId: entry.tenantId,
        name: entry.name,
        publicationName: entry.publicationName,
        kind: entry.kind,
        identityOrgId: entry.identityOrgId,
        placement: entry.placement,
      },
      CHANGED_BY,
      perHostLimit
    );
  } catch (error) {
    if (error instanceof EntryRefusedError) throw new RegisterRefused(error.reason);
    throw error;
  }
}

/**
 * One whole run: the entry's text in, one line out, and an exit code (0 when the register holds the
 * entry, 1 otherwise). The unexpected error is reported by its name alone: its message can carry
 * connection details.
 */
export async function runRegister(
  text: string,
  owner: RegisterWriter,
  log: (line: string) => void,
  perHostLimit?: number
): Promise<number> {
  try {
    const outcome = await registerEntry(owner, parseRegisterEntry(text), perHostLimit);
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
