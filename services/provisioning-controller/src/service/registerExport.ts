import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { readRegisterExportRows, PortalDbReader } from '../dbReaders.js';

/**
 * The register export the ring controller reads: a JSON list of
 * `{ tenantId, kind, tier, host, uid }`, with `kind` `tenant` or `demo`, `tier` the
 * owner's tier (null for a demo and for a paying tenant not yet set), `host` the short
 * name it runs on and `uid` its app host uid. Only placed tenants are exported: a tenant
 * with no host and slot has no running site for the ring controller to read, so it is
 * left out rather than holding every rollout. Departed tenants are left out by the
 * source's statement. Every entry is built from named fields, so no name or address
 * reaches the file.
 *
 * The file is replaced atomically (a sibling temporary file, synced, then renamed), so
 * a reader sees the old export or the new one, never a half of either. Any failed step
 * removes the temporary file. The export's modification time is the timestamp the
 * reader checks against its one-day limit.
 */

/** The longest an unchanged export is left as it is: well inside the reader's one-day limit. */
export const REGISTER_EXPORT_MAX_AGE_MS = 60 * 60 * 1000;

/** One register row as the writer needs it. `placed` says whether the row holds a host and a slot. */
export interface RegisterExportRow {
  readonly tenantId: string;
  readonly kind: 'REAL' | 'DEMO';
  readonly placed: boolean;
  readonly tier: 'ESSENTIAL' | 'PROFESSIONAL' | null;
  readonly host: string | null;
  readonly uid: number | null;
}

/** What a tick did: a new export, the same one kept, or the register could not be read or written. */
export type RegisterExportTick = 'written' | 'unchanged' | 'failed';

/** Anything that can say the register as it is now. */
export interface RegisterExportSource {
  snapshot(): Promise<{ readonly rows: readonly RegisterExportRow[] }>;
}

export interface RegisterExportWriterOptions {
  /** The absolute path the ring controller's reader is given. */
  readonly path: string;
  readonly source: RegisterExportSource;
  /** Receives a fixed code when a tick fails. Never a value, a path or the database's words. */
  readonly onProblem?: (code: string) => void;
  readonly now?: () => number;
}

export interface RegisterExportWriter {
  tick(): Promise<RegisterExportTick>;
}

/**
 * Renders the export text: the placed rows only, sorted by id, each entry built from
 * `tenantId` and `kind` alone. Refuses a duplicate id, which the reader would also refuse.
 */
export function renderRegisterExport(rows: readonly RegisterExportRow[]): string {
  // A row is exported only once it has both a host and a uid: uid is set after onboarding, so a row with a host but no uid is not yet addressable.
  const placed = rows.filter((row) => row.placed === true && row.uid !== null);
  const sorted = [...placed].sort((a, b) =>
    a.tenantId < b.tenantId ? -1 : a.tenantId > b.tenantId ? 1 : 0
  );
  const seen = new Set<string>();
  const entries = sorted.map((row) => {
    if (seen.has(row.tenantId)) throw new Error('the register holds a duplicate tenant id');
    seen.add(row.tenantId);
    return {
      tenantId: row.tenantId,
      kind: row.kind === 'REAL' ? 'tenant' : 'demo',
      tier: row.tier,
      host: row.host,
      uid: row.uid,
    };
  });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** The export's mode: owner read and write, the group read (the ring controller's account is in that group). */
export const EXPORT_MODE = 0o640;

/**
 * Replaces the file at `path` with `text`: a temporary sibling is written and synced,
 * renamed over the path, and the directory synced. Any failure, at any step, removes
 * the temporary file and rethrows. `beforeRename` exists only so a test can fail the
 * write at the last step; production passes nothing.
 */
export async function writeRegisterExportFile(
  path: string,
  text: string,
  beforeRename?: () => void
): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const file = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      EXPORT_MODE
    );
    try {
      // The mode is set explicitly, past the umask: the ring controller's account reads the file through the group.
      await file.chmod(EXPORT_MODE);
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    beforeRename?.();
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/**
 * Builds the writer. Each tick reads the register once and writes the export when the
 * placed tenants have changed since the last write, or when the last write is older than
 * the refresh age. A tick that cannot read the register writes nothing, so the last
 * export ages out and the reader holds.
 */
export function createRegisterExportWriter(
  options: RegisterExportWriterOptions
): RegisterExportWriter {
  if (!isAbsolute(options.path)) {
    throw new Error('the register export path is not absolute');
  }
  const now = options.now ?? Date.now;
  let lastDigest: string | undefined;
  let lastWrittenAt = Number.NEGATIVE_INFINITY;
  return {
    async tick(): Promise<RegisterExportTick> {
      let text: string;
      try {
        const snapshot = await options.source.snapshot();
        text = renderRegisterExport(snapshot.rows);
      } catch {
        options.onProblem?.('register-unreadable');
        return 'failed';
      }
      const digest = createHash('sha256').update(text).digest('hex');
      const at = now();
      if (digest === lastDigest && at - lastWrittenAt < REGISTER_EXPORT_MAX_AGE_MS) {
        return 'unchanged';
      }
      try {
        await writeRegisterExportFile(options.path, text);
      } catch {
        options.onProblem?.('register-export-not-written');
        return 'failed';
      }
      lastDigest = digest;
      lastWrittenAt = at;
      return 'written';
    },
  };
}

/**
 * The writer's source: the register rows the controller role can read, placed or not, with the
 * departed tenants already left out by the statement. Unreadable rows refuse the read.
 */
export class DatabaseExportSource implements RegisterExportSource {
  constructor(private readonly reader: PortalDbReader) {}

  async snapshot(): Promise<{ readonly rows: readonly RegisterExportRow[] }> {
    const raw = await readRegisterExportRows(this.reader, MAX_EXPORT_ROWS);
    if (raw.length > MAX_EXPORT_ROWS) throw new Error('the register is too large to export');
    return { rows: raw.map(exportRowOf) };
  }
}

/** The most rows one export reads: the same bound the reader's register read takes. */
const MAX_EXPORT_ROWS = 10_000;

function exportRowOf(raw: Record<string, unknown>): RegisterExportRow {
  const { tenant_id: id, kind, host, slot, tier, app_host_uid: uid } = raw;
  if (typeof id !== 'string') throw new Error('a register row has no tenant id');
  if (kind !== 'REAL' && kind !== 'DEMO') throw new Error('a register row has an unknown kind');
  if (host !== null && typeof host !== 'string') throw new Error('a register row has a bad host');
  if (slot !== null && (typeof slot !== 'number' || !Number.isInteger(slot))) {
    throw new Error('a register row has a bad slot');
  }
  if (tier !== null && tier !== 'ESSENTIAL' && tier !== 'PROFESSIONAL') {
    throw new Error('a register row has an unknown tier');
  }
  if (uid !== null && (typeof uid !== 'number' || !Number.isInteger(uid))) {
    throw new Error('a register row has a bad uid');
  }
  return {
    tenantId: id,
    kind,
    placed: host !== null && slot !== null,
    tier,
    host,
    uid,
  };
}
