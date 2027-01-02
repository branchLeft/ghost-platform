import {
  createListMembers,
  parseRingAssignments,
  RingAssignmentError,
  type RingAssignments,
} from './ringMembership.js';
import { RING_ORDER, type RingName } from './rings.js';
import type { RingControllerDependencies, RingMember } from './ringController.js';

/**
 * Ring membership computed each tick from the register the portal writes
 * (a rule over the register's `kind` and `tier`, plus a completeness rule):
 *
 * - ring 0 (`slot-0`) is the committed list of canaries: demo slot 0 and
 *   tenant zero, as opaque ids;
 * - ring 1 (`demos`) is every other demo slot;
 * - ring 2 (`entry`) is every other paying tenant on ESSENTIAL;
 * - ring 3 (`professional`) is every paying tenant on PROFESSIONAL, so it moves last;
 * - a paying tenant with no known tier holds the tick.
 *
 * Two controls close the holes a list on the host leaves open. Every tenant the
 * register holds must land in exactly one ring or the tick holds, so a new
 * tenant can never be stranded on an old Ghost and never be bumped twice. A
 * tenant's engine is read from the running site and checked against the
 * engine its kind implies, so a label can never stand in for a MySQL canary.
 *
 * Nothing here names a tenant. Every error message is free of ids, so a hold
 * that quotes one never leaks one.
 */

/** What the register says a tenant is. The register's `REAL` and `DEMO` become `tenant` and `demo` in its export. */
export type TenantKind = 'demo' | 'tenant';

/** The owner's tier for a paying tenant; null for a demo slot, and for a paying tenant not yet set. */
export type TenantTier = 'ESSENTIAL' | 'PROFESSIONAL' | null;

/** One register entry as this adapter needs it: an opaque id, a kind, a tier, and where the tenant runs. */
export interface RegisterTenant {
  readonly tenantId: string;
  readonly kind: TenantKind;
  readonly tier: TenantTier;
  /** The host's short name, or null until placed. */
  readonly host: string | null;
  /** The app host uid the tenant's site runs as, or null until placed. */
  readonly uid: number | null;
}

/** Where a placed tenant runs: what the probe reader is asked with. */
export interface PlacementAddress {
  readonly host: string;
  readonly uid: number;
}

/**
 * The source of the tenant list on `ops1`: the host-readable export of the
 * register. It returns the raw document, which this module parses strictly. It
 * throws when it cannot read; it never returns an empty list to mean "could
 * not tell".
 */
export type ReadRegister = () => Promise<unknown>;

/**
 * The probe reader's side of this adapter (adapter 5, built separately): the
 * database client the running Ghost reports, for one tenant, as the site's
 * own sidecar reports it (`sqlite3`, `mysql` or `mysql2`). It throws when the
 * site does not answer.
 */
export interface RunningEngineReader {
  readDatabaseClient(tenantId: string): Promise<string>;
}

/** The register export or the probe reader is not built or not reachable, so nothing can be listed. */
export class SourceUnavailableError extends Error {
  constructor(readonly source: 'register' | 'engine-reader') {
    super(
      source === 'register'
        ? 'the tenant register export is not available'
        : 'the running-site engine reader is not available'
    );
    this.name = 'SourceUnavailableError';
  }
}

/** A ring would not hold every register tenant exactly once. */
export class RingCompletenessError extends RingAssignmentError {
  constructor(message: string) {
    super(message);
    this.name = 'RingCompletenessError';
  }
}

/** The engine the running site reports is not the engine the tenant's kind implies. */
export class EngineMismatchError extends RingAssignmentError {
  constructor() {
    super('the engine a running site reports does not match the engine its kind implies');
    this.name = 'EngineMismatchError';
  }
}

/** Stands in for the register export until it is delivered. Every call throws, so every tick holds. */
export const unavailableRegister: ReadRegister = () =>
  Promise.reject(new SourceUnavailableError('register'));

/** Stands in for the probe reader until it is delivered. Every call throws, so every tick holds. */
export const unavailableEngineReader: RunningEngineReader = {
  readDatabaseClient: () => Promise.reject(new SourceUnavailableError('engine-reader')),
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPlainId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value === value.trim();

const REGISTER_FIELDS: readonly string[] = ['tenantId', 'kind', 'tier', 'host', 'uid'];
const TIERS: readonly unknown[] = ['ESSENTIAL', 'PROFESSIONAL'];

/**
 * The register export, strictly: a non-empty list of `{ tenantId, kind }`, an id
 * once, a kind that is one of the two. An empty list is refused because a
 * register with no tenant in it is far more likely a read that failed than an
 * estate that is empty, and the canaries are in it.
 */
export function parseRegister(input: unknown): readonly RegisterTenant[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new RingAssignmentError('the register export must be a list holding at least one tenant');
  }
  const seen = new Set<string>();
  const parsed: RegisterTenant[] = [];
  for (const entry of input as unknown[]) {
    if (!isPlainObject(entry)) {
      throw new RingAssignmentError('a register entry is not an object');
    }
    for (const key of Object.keys(entry)) {
      if (!REGISTER_FIELDS.includes(key)) {
        throw new RingAssignmentError(`a register entry has a field '${key}' that is not known`);
      }
    }
    const { tenantId, kind, tier, host, uid } = entry;
    if (!isPlainId(tenantId)) {
      throw new RingAssignmentError('a register entry has a tenant id that is not a plain string');
    }
    if (kind !== 'demo' && kind !== 'tenant') {
      throw new RingAssignmentError(
        "a register entry has a kind that is neither 'demo' nor 'tenant'"
      );
    }
    if (tier !== null && !TIERS.includes(tier)) {
      throw new RingAssignmentError('a register entry has a tier that is neither a known tier nor null');
    }
    if (host !== null && !isPlainId(host)) {
      throw new RingAssignmentError('a register entry has a host that is not a plain string or null');
    }
    if (uid !== null && !(Number.isInteger(uid) && (uid as number) >= 0)) {
      throw new RingAssignmentError('a register entry has a uid that is not a whole number or null');
    }
    if (seen.has(tenantId)) {
      throw new RingAssignmentError('a tenant appears twice in the register export');
    }
    seen.add(tenantId);
    parsed.push(
      Object.freeze({
        tenantId,
        kind,
        tier: tier as TenantTier,
        host: host as string | null,
        uid: uid as number | null,
      })
    );
  }
  return Object.freeze(parsed);
}

/**
 * Ring 0, as opaque ids: demo slot 0 and tenant zero only. The two ids are recorded here in a reviewed change;
 * while the list does not hold exactly one demo and one paying tenant that are
 * both in the register, every tick holds.
 */
export const RING_ZERO_CANARY_IDS: readonly string[] = Object.freeze<string[]>([]);

/**
 * Checks the canary list against the register and returns it in list order.
 * Exactly two ids, each once, each in the register, one a demo and one a
 * paying tenant. Anything else is a hold, because a ring 0 of the wrong
 * tenants is a release started on the wrong ones.
 */
export function checkCanaries(
  register: readonly RegisterTenant[],
  canaries: readonly string[]
): readonly string[] {
  if (canaries.length !== 2) {
    throw new RingAssignmentError('ring 0 needs exactly two canaries: one demo slot, one tenant');
  }
  const kinds = new Map(register.map((t) => [t.tenantId, t.kind] as const));
  const found: TenantKind[] = [];
  for (const id of canaries) {
    if (!isPlainId(id)) {
      throw new RingAssignmentError('a ring 0 canary id is not a plain string');
    }
    const kind = kinds.get(id);
    if (kind === undefined) {
      throw new RingAssignmentError('a ring 0 canary is not in the register');
    }
    found.push(kind);
  }
  if (new Set(canaries).size !== canaries.length) {
    throw new RingAssignmentError('a ring 0 canary is listed twice');
  }
  if (!found.includes('demo') || !found.includes('tenant')) {
    throw new RingAssignmentError('ring 0 needs one demo slot and one tenant as its canaries');
  }
  return Object.freeze([...canaries]);
}

/**
 * The one place the ring comes from. It returns every ring the tenant is
 * placed in so that the completeness check, not this function, is what
 * guarantees one. Option C places by `kind` alone; moving to a tier field is
 * a change to this function and to nothing else.
 */
export type RingRule = (tenant: RegisterTenant) => readonly RingName[];

export const ringByKind: RingRule = (tenant) => {
  if (tenant.kind === 'demo') return ['demos'];
  if (tenant.tier === 'PROFESSIONAL') return ['professional'];
  // A paying site on ESSENTIAL, or with no tier set, goes to entry: the same rule as the portal's approval.
  if (tenant.tier === 'ESSENTIAL' || tenant.tier === null) return ['entry'];
  // A tier this reader does not know is not placed on a guess: the tick holds.
  throw new RingAssignmentError('a paying site has a tier this reader does not know, so the tick holds');
};

/**
 * Where a tenant runs, from the same register read. Throws when the tenant is
 * not in the register or is not placed, so the caller holds rather than
 * addresses a site it cannot reach.
 */
export type Locate = (tenantId: string) => Promise<PlacementAddress>;

export function createLocate(readRegister: ReadRegister): Locate {
  return async (tenantId) => {
    const register = parseRegister(await readRegister());
    const found = register.find((t) => t.tenantId === tenantId);
    if (found === undefined) {
      throw new RingCompletenessError('a tenant asked for is not in the register');
    }
    if (found.host === null || found.uid === null) {
      throw new RingAssignmentError('a tenant asked for is not placed on a host');
    }
    return Object.freeze({ host: found.host, uid: found.uid });
  };
}

/**
 * The completeness rule. Every register tenant is counted across every ring:
 * none is a tenant that is never bumped, more than one a tenant bumped out of
 * turn. An id in a ring that the register does not hold is refused too.
 */
export function assertComplete(
  register: readonly RegisterTenant[],
  rings: Readonly<Record<RingName, readonly string[]>>
): void {
  const counts = new Map<string, number>();
  for (const ring of RING_ORDER) {
    for (const id of rings[ring]) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const known = new Set(register.map((t) => t.tenantId));
  for (const id of counts.keys()) {
    if (!known.has(id)) {
      throw new RingCompletenessError('a ring holds a tenant that the register does not');
    }
  }
  for (const { tenantId } of register) {
    const count = counts.get(tenantId) ?? 0;
    if (count === 0) {
      throw new RingCompletenessError('a tenant in the register is in no ring');
    }
    if (count > 1) {
      throw new RingCompletenessError('a tenant in the register is in more than one ring');
    }
  }
}

/** The rings for a register: canaries into ring 0, every other tenant by the rule, then the completeness rule. */
export function placeRings(
  register: readonly RegisterTenant[],
  canaries: readonly string[],
  rule: RingRule = ringByKind
): RingAssignments {
  const ring0 = checkCanaries(register, canaries);
  const placed: Record<RingName, string[]> = {
    'slot-0': [...ring0],
    demos: [],
    entry: [],
    professional: [],
  };
  for (const tenant of register) {
    if (ring0.includes(tenant.tenantId)) continue;
    for (const ring of rule(tenant)) {
      if (!(RING_ORDER as readonly string[]).includes(ring)) {
        throw new RingCompletenessError(
          'the ring rule placed a tenant in a ring that does not exist'
        );
      }
      placed[ring].push(tenant.tenantId);
    }
  }
  assertComplete(register, placed);
  return parseRingAssignments(placed);
}

/** The ring sizes, with no id in them: what a tick logs. */
export function ringSizes(assignments: RingAssignments): Readonly<Record<RingName, number>> {
  return Object.freeze({
    'slot-0': assignments['slot-0'].length,
    demos: assignments.demos.length,
    entry: assignments.entry.length,
    professional: assignments.professional.length,
  });
}

/** The engine a kind implies: the descriptor's own rule (demo is SQLite, a paying tenant is MySQL). */
export const engineForKind = (kind: TenantKind): RingMember['engine'] =>
  kind === 'demo' ? 'sqlite' : 'mysql';

/** Ghost's configured database client, as the running site reports it, as one of the two engines. */
export function engineFromClient(client: unknown): RingMember['engine'] {
  if (client === 'sqlite3' || client === 'sqlite') return 'sqlite';
  if (client === 'mysql' || client === 'mysql2') return 'mysql';
  throw new RingAssignmentError('a running site reports a database client that is not known');
}

export interface RegisterMembershipOptions {
  readRegister: ReadRegister;
  engines: RunningEngineReader;
  /** Defaults to the committed `RING_ZERO_CANARY_IDS`. */
  canaries?: readonly string[];
  /** Defaults to `ringByKind`. */
  rule?: RingRule;
}

export interface RegisterMembership {
  /** The controller's `listMembers`. Throws, so the controller holds, on anything it cannot place or read. */
  readonly listMembers: RingControllerDependencies['listMembers'];
  /** The rings this tick runs on, from the one read of the register. */
  assignments(): Promise<RingAssignments>;
  /** The ring sizes of the same read, never an id. */
  sizes(): Promise<Readonly<Record<RingName, number>>>;
}

/**
 * Build one per tick. The register is read once, on the first call, and every
 * ring of that tick is placed from that one read, so a tenant onboarded
 * mid-release joins at the next tick and is never in two rings or none. A read
 * that fails fails every later call of the tick the same way. The engine of
 * each member is read from the running site when its ring is listed, and a
 * member whose running engine is not the engine its kind implies is refused,
 * not trusted.
 */
export function createRegisterMembership(options: RegisterMembershipOptions): RegisterMembership {
  const canaries = options.canaries ?? RING_ZERO_CANARY_IDS;
  let snapshot:
    Promise<{ assignments: RingAssignments; kinds: ReadonlyMap<string, TenantKind> }> | undefined;

  const load = () => {
    snapshot ??= (async () => {
      const register = parseRegister(await options.readRegister());
      return {
        assignments: placeRings(register, canaries, options.rule),
        kinds: new Map(register.map((t) => [t.tenantId, t.kind] as const)),
      };
    })();
    return snapshot;
  };

  const listMembers: RegisterMembership['listMembers'] = async (ring) => {
    const { assignments, kinds } = await load();
    const engineOf = async (tenantId: string): Promise<RingMember['engine']> => {
      const kind = kinds.get(tenantId);
      if (kind === undefined) {
        throw new RingCompletenessError('a ring holds a tenant that the register does not');
      }
      const running = engineFromClient(await options.engines.readDatabaseClient(tenantId));
      if (running !== engineForKind(kind)) throw new EngineMismatchError();
      return running;
    };
    return createListMembers(assignments, engineOf)(ring);
  };

  return {
    listMembers,
    assignments: async () => (await load()).assignments,
    sizes: async () => ringSizes((await load()).assignments),
  };
}
