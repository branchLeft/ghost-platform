import { SITES_DOMAIN } from './sitesDomain.js';
import {
  ALL_APPROVAL_SCOPES,
  MEDIA_MODES,
  type ApprovalLedger,
  type MediaMode,
  type RecordedApproval,
  type RegisterEntry,
  type TenantRegisterReader,
} from './ports.js';

/**
 * The approval ledger and the tenant register read from the portal database,
 * behind the same two ports the file readers sit behind. The controller reads
 * as the database's `portal_controller` role and as nothing wider: every read
 * is one read-only transaction that drops to that role first, so a login that
 * holds more still reads with what the role holds (SELECT on the approvals,
 * the register columns the plan takes and two columns of the connected
 * domains). The provisioning API's login is no member of that role: its reads
 * run as `portal_provisioning_api`, the same reads and no write at all. Nothing here writes, and no statement is built from a value.
 *
 * Like the file readers, each call reads again, so an approval is seen at the
 * step that checks it. Anything unreadable or malformed throws, and a throw
 * stops the run. A tenant the register has no row for is `undefined`.
 *
 * This module imports no database driver: a deployment hands it a pool
 * (`SqlPool`), which the `pg` pool satisfies as it is.
 */

/** The role every read runs as. The login that connects is a member of it and inherits nothing. */
export const CONTROLLER_ROLE = 'portal_controller';

/** The role the provisioning API's reads run as, which its login alone is a member of. */
export const PROVISIONING_API_ROLE = 'portal_provisioning_api';

/** One statement's rows. */
export interface SqlResult {
  readonly rows: readonly Record<string, unknown>[];
}

/** One connection, taken from a pool and given back. */
export interface SqlSession {
  query(text: string, values?: readonly unknown[]): Promise<SqlResult>;
  /** An error given discards the connection rather than returning it to the pool. */
  release(error?: Error): void;
}

export interface SqlPool {
  connect(): Promise<SqlSession>;
}

/**
 * The database could not be read, or answered with something the controller will not act on. It
 * carries the SQLSTATE or the system error code when there is one, and never the database's own
 * message, which can name a host, a column or a value.
 */
export class PortalDatabaseError extends Error {
  readonly code: string | undefined;
  constructor(
    readonly problem: string,
    cause?: unknown
  ) {
    const raw = (cause as { code?: unknown } | undefined)?.code;
    const code = typeof raw === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(raw) ? raw : undefined;
    // The cause is kept for a debugger; the message, which is all a log line carries, is fixed text.
    super(
      `The portal database could not be read: ${problem}${code === undefined ? '' : ` (${code})`}.`,
      { cause }
    );
    this.name = 'PortalDatabaseError';
    this.code = code;
  }
}

type Query = (
  text: string,
  values?: readonly unknown[]
) => Promise<readonly Record<string, unknown>[]>;

/** Runs reads as one fixed role, the controller's unless told otherwise, each in its own read-only transaction. */
export class PortalDbReader {
  constructor(
    private readonly pool: SqlPool,
    private readonly role: typeof CONTROLLER_ROLE | typeof PROVISIONING_API_ROLE = CONTROLLER_ROLE
  ) {}

  async read<T>(work: (query: Query) => Promise<T>): Promise<T> {
    let session: SqlSession;
    try {
      session = await this.pool.connect();
    } catch (e) {
      throw new PortalDatabaseError('it could not be reached', e);
    }
    let discard: Error | undefined;
    try {
      await session.query('BEGIN READ ONLY');
      await session.query(`SET LOCAL ROLE ${this.role}`);
      const result = await work(async (text, values) => (await session.query(text, values)).rows);
      await session.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await session.query('ROLLBACK');
      } catch {
        discard = new Error('the transaction could not be rolled back');
      }
      throw e instanceof PortalDatabaseError ? e : new PortalDatabaseError('a read failed', e);
    } finally {
      session.release(discard);
    }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isMediaMode = (v: unknown): v is MediaMode => (MEDIA_MODES as readonly unknown[]).includes(v);

/** A stored value that is not the shape the table promises: the row is not acted on. */
const unexpected = (what: string): PortalDatabaseError =>
  new PortalDatabaseError(`${what} is not in the shape the table promises`);

function asApproval(row: Record<string, unknown>): RecordedApproval {
  const { approval_id: id, tenant_id: tenant, approved_at: at, scopes } = row;
  if (!isText(id) || !isText(tenant)) throw unexpected('an approval');
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw unexpected('an approval time');
  if (
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    !scopes.every((s) => (ALL_APPROVAL_SCOPES as readonly unknown[]).includes(s))
  ) {
    throw unexpected('an approval scope list');
  }
  return {
    approvalId: id,
    tenantId: tenant,
    approvedAt: at.toISOString(),
    scopes: scopes as RecordedApproval['scopes'],
  };
}

export class DbApprovalLedger implements ApprovalLedger {
  constructor(private readonly reader: PortalDbReader) {}

  async find(approvalId: string): Promise<RecordedApproval | undefined> {
    // The column is a uuid: anything else is an id no approval can have, not a database error.
    if (!UUID.test(approvalId)) return undefined;
    const rows = await this.reader.read((query) =>
      query(
        'SELECT approval_id, tenant_id, approved_at, scopes FROM portal.approval WHERE approval_id = $1',
        [approvalId.toLowerCase()]
      )
    );
    if (rows.length > 1) throw unexpected('an approval id that appears twice');
    const [row] = rows;
    return row === undefined ? undefined : asApproval(row);
  }
}

/**
 * The register row and the tenant's connected domain names, in one statement so they are one
 * snapshot. Only columns the controller role holds are named.
 */
const REGISTER_QUERY = `
SELECT r.tenant_id, r.tenant_name, r.kind, r.demo_id, r.host, r.slot, r.state_folder,
       r.media_folder, r.media_bucket, r.image_digest, r.mail_enabled, r.backups_enabled,
       r.media_mode, r.publication_name, r.tagline,
       ARRAY(SELECT d.fqdn FROM portal.connected_domain d
              WHERE d.tenant_id = r.tenant_id ORDER BY d.fqdn) AS hostnames
  FROM portal.tenant_register r
 WHERE r.tenant_id = $1`;

/**
 * The slot's name the plan uses: the host and the slot number the register places the tenant at.
 * The register holds no name for a slot and the controller role cannot read the tenant's own, so
 * the name is derived from the placement, which is also what makes it unlike the tenant's name.
 * An unplaced tenant has none, and the plan refuses the entry for it.
 */
export function slotNameOf(host: unknown, slot: unknown): string {
  return typeof host === 'string' && typeof slot === 'number' ? `${host}-${String(slot)}` : '';
}

export { SITES_DOMAIN };

/**
 * A real tenant with no connected domain of its own is given its sites address, so the plan asks
 * the edge for it. A demo or test slot, and a real tenant that has a domain, keep the names the
 * database holds. A real tenant without a name gets none; the validator refuses the entry for it.
 */
function hostnamesOf(
  kind: unknown,
  name: unknown,
  connected: readonly string[]
): readonly string[] {
  if (connected.length > 0 || kind !== 'REAL' || typeof name !== 'string') return connected;
  return [`${name}.${SITES_DOMAIN}`];
}

/**
 * An unset fact becomes the value the controller's own check refuses (`''`), so the plan stops
 * naming the field, rather than a value being guessed here. The register's port and uid are not
 * read: the host owns them, and the register holds only a copy the recorder writes after a run.
 */
function asEntry(row: Record<string, unknown>): RegisterEntry {
  const text = (v: unknown, what: string): string => {
    if (v === null) return '';
    if (typeof v !== 'string') throw unexpected(what);
    return v;
  };
  const {
    tenant_id: tenantId,
    host,
    slot,
    image_digest: digest,
    mail_enabled: mail,
    backups_enabled: backups,
    media_mode: mode,
    hostnames,
    tenant_name: name,
    publication_name: publicationName,
    tagline,
    kind,
    demo_id: demoId,
  } = row;
  if (!isText(tenantId)) throw unexpected('a tenant id');
  if (demoId !== null && typeof demoId !== 'string') throw unexpected('the trial id');
  if (typeof mail !== 'boolean' || typeof backups !== 'boolean') throw unexpected('a switch');
  if (!isMediaMode(mode)) throw unexpected('the media mode');
  if (!Array.isArray(hostnames) || !hostnames.every((h) => typeof h === 'string')) {
    throw unexpected('a connected domain list');
  }
  if (host !== null && typeof host !== 'string') throw unexpected('the host');
  if (slot !== null && typeof slot !== 'number') throw unexpected('the slot');
  if (name !== null && typeof name !== 'string') throw unexpected('the tenant name');
  if (publicationName !== null && typeof publicationName !== 'string') {
    throw unexpected('the publication name');
  }
  if (tagline !== null && typeof tagline !== 'string') throw unexpected('the tagline');
  return {
    tenantId,
    mediaFolder: text(row['media_folder'], 'the media folder'),
    stateFolder: text(row['state_folder'], 'the state folder'),
    mediaBucket: text(row['media_bucket'], 'the media bucket'),
    appHostSlot: slotNameOf(host, slot),
    hostnames: hostnamesOf(kind, name, hostnames as readonly string[]),
    mail,
    backups,
    mediaMode: mode,
    ...(digest !== null && { imageDigest: text(digest, 'the image digest') }),
    // The tenant's slug is its name as the register stores it. A demo slot has none.
    ...(name !== null && { slug: name }),
    ...(publicationName !== null && { publicationName }),
    ...(tagline !== null && { tagline }),
    // A real customer the register links to a trial. Not a plan input: see `RegisterEntry.fromTrial`.
    ...(kind === 'REAL' && demoId !== null && { fromTrial: true as const }),
  };
}

export class DbRegisterReader implements TenantRegisterReader {
  constructor(private readonly reader: PortalDbReader) {}

  async read(tenantId: string): Promise<RegisterEntry | undefined> {
    if (!UUID.test(tenantId)) return undefined;
    const rows = await this.reader.read((query) => query(REGISTER_QUERY, [tenantId.toLowerCase()]));
    if (rows.length > 1) throw unexpected('a tenant that appears twice');
    const [row] = rows;
    return row === undefined ? undefined : asEntry(row);
  }

  /**
   * The slugs of the paid tenants (a tier is set) with no approved departure, in register order. Read
   * by the site rollout only. An erasure request is not excluded here: the controller role cannot
   * read that table.
   */
  async paidSlugs(): Promise<string[]> {
    const rows = await this.reader.read((query) =>
      query(
        `SELECT r.tenant_name FROM portal.tenant_register r
          WHERE r.tier IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM portal.approval a
                             WHERE a.tenant_id = r.tenant_id AND 'departure' = ANY (a.scopes))
          ORDER BY r.tenant_id`
      )
    );
    return rows
      .map((row) => row['tenant_name'])
      .filter((name): name is string => typeof name === 'string');
  }

  /** Every tenant the register holds, each read through `read`. Used to find a site by its slug. */
  async list(): Promise<RegisterEntry[]> {
    const ids = await this.reader.read((query) =>
      query('SELECT r.tenant_id FROM portal.tenant_register r ORDER BY r.tenant_id')
    );
    const entries: RegisterEntry[] = [];
    for (const row of ids) {
      const id = row['tenant_id'];
      if (typeof id !== 'string') throw unexpected('a tenant id');
      const entry = await this.read(id);
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }
}

/**
 * How many approval rows the controller role can read, as one number. The statement counts and
 * reads back nothing else, so no row, id or tenant can reach a caller through it. A reply that is
 * not one whole count is refused.
 */
export async function countReadableApprovals(reader: PortalDbReader): Promise<number> {
  const rows = await reader.read((query) =>
    query('SELECT count(*)::int AS n FROM portal.approval')
  );
  const n = rows.length === 1 ? rows[0]?.['n'] : undefined;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw unexpected('the approval count');
  }
  return n;
}

/**
 * Which tenants the register holds, whether each has a place and which trial each came from: the
 * five columns the API needs (`tenant_id`, `kind`, `host`, `slot`, `demo_id`), every row, at most `limit` + 1 so a caller
 * can tell the register is too big to take whole. One fixed statement with no value in it.
 */
export async function readRegisterRows(
  reader: PortalDbReader,
  limit: number
): Promise<readonly Record<string, unknown>[]> {
  if (!Number.isInteger(limit) || limit < 1) throw unexpected('the register read limit');
  return reader.read((query) =>
    query(
      `SELECT r.tenant_id, r.kind, r.host, r.slot, r.demo_id FROM portal.tenant_register r
        ORDER BY r.tenant_id LIMIT ${String(limit + 1)}`
    )
  );
}

/**
 * The register rows the ring controller's export is written from: the tenant, its kind, its tier,
 * the host and slot it runs in, and its app host uid. A tenant with an approved departure is left
 * out here, in the statement, so the export never names a site the portal has let go. The erasure
 * request is not readable by this role, so an erased tenant is not excluded here (see the export's
 * notes). One fixed statement with no value in it; the same limit rule as `readRegisterRows`.
 */
export async function readRegisterExportRows(
  reader: PortalDbReader,
  limit: number
): Promise<readonly Record<string, unknown>[]> {
  if (!Number.isInteger(limit) || limit < 1) throw unexpected('the register read limit');
  return reader.read((query) =>
    query(
      `SELECT r.tenant_id, r.kind, r.host, r.slot, r.tier, r.app_host_uid FROM portal.tenant_register r
        WHERE NOT EXISTS (SELECT 1 FROM portal.approval a
                           WHERE a.tenant_id = r.tenant_id AND 'departure' = ANY (a.scopes))
        ORDER BY r.tenant_id LIMIT ${String(limit + 1)}`
    )
  );
}

/**
 * Every approval row the controller role can read, in id order, for the read-only plan mode. The
 * same four columns `DbApprovalLedger.find` takes, and each row is checked the same way.
 */
export async function listApprovals(reader: PortalDbReader): Promise<RecordedApproval[]> {
  const rows = await reader.read((query) =>
    query(
      'SELECT approval_id, tenant_id, approved_at, scopes FROM portal.approval ORDER BY approval_id'
    )
  );
  return rows.map(asApproval);
}

/**
 * How many register rows the controller role can read, as one number, for the read-only plan
 * mode. A reply that is not one whole count is refused, as `countReadableApprovals` refuses it.
 */
export async function countRegisterRows(reader: PortalDbReader): Promise<number> {
  const rows = await reader.read((query) =>
    query('SELECT count(*)::int AS n FROM portal.tenant_register')
  );
  const n = rows.length === 1 ? rows[0]?.['n'] : undefined;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw unexpected('the register count');
  }
  return n;
}
