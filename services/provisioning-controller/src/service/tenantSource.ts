import { createHash } from 'node:crypto';
import { openPortalPool, type OpenedPool } from '../dbConfig.js';
import { readRegisterRows, PortalDbReader, PROVISIONING_API_ROLE } from '../dbReaders.js';
import { ServiceConfigError, type RegisterDatabaseConfig } from './config.js';

/**
 * Where the provisioning API's tenants come from when they are not a file: the
 * portal database's register. It is read as the API's own read-only role, and only
 * for the five columns that say which tenants exist, what kind they are, whether
 * they have a place and which trial they came from. The statement is in `dbReaders.ts`, with the controller's
 * other reads. Nothing here writes, and no statement is built from a value.
 *
 * Every read is of the register as it is now. Nothing is kept between calls, so a
 * customer added after the service started is served at its next call and one
 * removed is refused at its next, and nothing here ever answers from an earlier
 * call's rows.
 */

/** Why the register could not be read. A code only: never a value, a host or the database's words. */
export type TenantSourceProblem = 'unreachable' | 'timeout' | 'malformed' | 'too-many';

export class TenantSourceError extends Error {
  constructor(readonly problem: TenantSourceProblem) {
    super(`the tenant register could not be read: ${problem}`);
    this.name = 'TenantSourceError';
  }
}

/** One register row, as much of it as the API acts on. */
export interface RegisterRow {
  readonly tenantId: string;
  readonly kind: 'REAL' | 'DEMO';
  /** Whether the row holds a host and a slot. */
  readonly placed: boolean;
  /** The trial the tenant came from, linked by the database at sign-up; null when there is none. */
  readonly demoId: string | null;
}

/** The register at one moment: what one call is answered from, and nothing later. */
export class RegisterSnapshot {
  private readonly byId = new Map<string, RegisterRow>();

  constructor(readonly rows: readonly RegisterRow[]) {
    for (const row of rows) this.byId.set(row.tenantId, row);
  }

  rowOf(tenantId: string): RegisterRow | undefined {
    return this.byId.get(tenantId);
  }

  /** A fingerprint of what the snapshot says, so a change in the register is a change in this. */
  get digest(): string {
    const text = this.rows
      .map((r) => `${r.tenantId}:${r.kind}:${String(r.placed)}:${r.demoId ?? ''}`)
      .join('\n');
    return createHash('sha256').update(text).digest('hex');
  }
}

export interface TenantSource {
  /** The register as it is now. Rejects with `TenantSourceError`; never answers from an earlier read. */
  snapshot(): Promise<RegisterSnapshot>;
}

/**
 * Whether the API serves a tenant: the register holds a real tenant by that id,
 * and it has not left. A demo slot is no customer. A tenant that has left is one
 * with an approved departure whose place the host has cleared; while its
 * departure runs it keeps its place and is still served, so its owner can see
 * the departure through. A real tenant that has no place yet is served: the
 * owner's approval is what gives it one, and the controller refuses to plan an
 * unplaced tenant, so serving it here approves nothing that could run.
 */
export function isServed(row: RegisterRow | undefined, departureApproved: boolean): boolean {
  if (row === undefined) return false;
  if (row.kind !== 'REAL') return false;
  return !(departureApproved && !row.placed);
}

/** The most tenants one read accepts. Beyond it the register is refused, not truncated. */
export const MAX_TENANTS = 10_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function asRow(raw: Record<string, unknown>): RegisterRow {
  const { tenant_id: id, kind, host, slot, demo_id: demoId } = raw;
  if (typeof id !== 'string' || !UUID.test(id)) throw new TenantSourceError('malformed');
  if (kind !== 'REAL' && kind !== 'DEMO') throw new TenantSourceError('malformed');
  if (host !== null && typeof host !== 'string') throw new TenantSourceError('malformed');
  if (slot !== null && (typeof slot !== 'number' || !Number.isInteger(slot))) {
    throw new TenantSourceError('malformed');
  }
  if (demoId !== null && (typeof demoId !== 'string' || !UUID.test(demoId))) {
    throw new TenantSourceError('malformed');
  }
  return { tenantId: id, kind, placed: host !== null && slot !== null, demoId };
}

export interface DatabaseTenantSourceOptions {
  /** How long one read may take before the call is refused. */
  readonly timeoutMs: number;
}

export class DatabaseTenantSource implements TenantSource {
  constructor(
    private readonly reader: PortalDbReader,
    private readonly options: DatabaseTenantSourceOptions
  ) {}

  async snapshot(): Promise<RegisterSnapshot> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TenantSourceError('timeout')), this.options.timeoutMs);
    });
    const read = readRegisterRows(this.reader, MAX_TENANTS).catch((cause: unknown) => {
      throw cause instanceof TenantSourceError ? cause : new TenantSourceError('unreachable');
    });
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
      // A read that loses the race may still fail later; that is not another refusal.
      read.catch(() => undefined);
    }
    if (rows.length > MAX_TENANTS) throw new TenantSourceError('too-many');
    const parsed = rows.map(asRow);
    if (new Set(parsed.map((r) => r.tenantId)).size !== parsed.length) {
      throw new TenantSourceError('malformed');
    }
    return new RegisterSnapshot(parsed);
  }
}

/**
 * Opens the database source from its settings. Whatever stops it (a password file the trusted-file
 * checks refuse, one that is empty, a driver that will not load) is one `ServiceConfigError`, the
 * same refusal to start as any other bad setting, and says only that it could not be opened:
 * never a path's text, a password or the database's words. There is no other source to fall to.
 */
export async function openDatabaseTenantSource(
  config: RegisterDatabaseConfig,
  open: typeof openPortalPool = openPortalPool
): Promise<{
  readonly source: DatabaseTenantSource;
  /** The same reader, for the site names an approval reads (see approvalWiring.ts). */
  readonly reader: PortalDbReader;
  readonly pool: OpenedPool;
}> {
  let pool: OpenedPool;
  try {
    pool = await open(config.database);
  } catch {
    throw new ServiceConfigError(
      'the register database settings cannot be used: it was not opened'
    );
  }
  const reader = new PortalDbReader(pool.pool, PROVISIONING_API_ROLE);
  return {
    source: new DatabaseTenantSource(reader, { timeoutMs: config.timeoutMs }),
    reader,
    pool,
  };
}
