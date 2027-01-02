/**
 * What the ring controller's host reads each tick: the tenant register, one
 * entry per tenant the portal still runs, as one JSON array.
 *
 *   [{"tenantId":"<uuid>","kind":"tenant"|"demo","tier":"ESSENTIAL"|"PROFESSIONAL"|null,"host":<string|null>,"uid":<number|null>}]
 *
 * `kind` is the register's `REAL` read as `tenant` and `DEMO` as `demo`. `tier`
 * is the owner's setting, null for a demo slot and for a paying tenant not yet
 * set. `host` and `uid` are where the tenant runs and its app host uid, null
 * until placed. No name, slug, email or address is in it, and a tenant that
 * has left or was erased is not in it at all: its site is not the controller's
 * to move.
 */

/** The register's kinds as the export names them. */
export type RingRegisterKind = 'tenant' | 'demo';

/** The tiers a paying tenant can hold. */
export type RingRegisterTier = 'ESSENTIAL' | 'PROFESSIONAL' | null;

export interface RingRegisterEntry {
  readonly tenantId: string;
  readonly kind: RingRegisterKind;
  readonly tier: RingRegisterTier;
  readonly host: string | null;
  readonly uid: number | null;
}

/** One register row as the owner's database layer reads it, with its departed flag. */
export interface RingRegisterRow {
  readonly tenantId: string;
  readonly kind: string;
  readonly tier: string | null;
  readonly host: string | null;
  readonly uid: number | null;
  readonly erasureStatus: string | null;
  readonly departed: boolean;
}

/** The one thing this export needs of the owner's database layer. */
export interface RingRegisterSource {
  listRingRegisterRows(): Promise<readonly RingRegisterRow[]>;
}

/** Raised when a row holds a value the export does not know; the run fails rather than guess. */
export class RingRegisterRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RingRegisterRowError';
  }
}

const KIND_NAMES: Readonly<Record<string, RingRegisterKind>> = Object.freeze({
  REAL: 'tenant',
  DEMO: 'demo',
});

const TIER_NAMES: readonly string[] = Object.freeze(['ESSENTIAL', 'PROFESSIONAL']);

/** The export of one row. Throws on a kind or tier the export does not know. */
function entryOf(row: RingRegisterRow): RingRegisterEntry {
  const kind = KIND_NAMES[row.kind];
  if (kind === undefined) {
    throw new RingRegisterRowError('a register row has a kind the export does not know');
  }
  if (row.tier !== null && !TIER_NAMES.includes(row.tier)) {
    throw new RingRegisterRowError('a register row has a tier the export does not know');
  }
  return Object.freeze({
    tenantId: row.tenantId,
    kind,
    tier: row.tier as RingRegisterTier,
    host: row.host,
    uid: row.uid,
  });
}

/**
 * The register as the controller reads it: every tenant that has not left and
 * whose erasure has not reached key destruction, in the source's order. A
 * departed tenant is left out, so the controller never moves a site the
 * portal has let go.
 */
export function toRingRegister(rows: readonly RingRegisterRow[]): readonly RingRegisterEntry[] {
  return Object.freeze(
    rows
      .filter((row) => !row.departed && row.erasureStatus !== 'key_destroyed')
      .map(entryOf)
  );
}

/** The text the host reads: one JSON array on one line, with a newline. */
export async function renderRingRegister(source: RingRegisterSource): Promise<string> {
  return `${JSON.stringify(toRingRegister(await source.listRingRegisterRows()))}\n`;
}
