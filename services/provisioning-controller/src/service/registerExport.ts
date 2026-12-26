import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

/**
 * The register export the ring controller reads: a JSON list of `{ tenantId, kind }`
 * with `kind` `tenant` or `demo`. The portal database's register owns the facts; this
 * writer holds nothing but what the reader needs, so no name, address or placement
 * reaches the file.
 *
 * The file is replaced atomically (a sibling temporary file, synced, then renamed), so
 * a reader sees the old export or the new one, never a half of either. The export's
 * modification time is the timestamp the reader checks against its one-day limit.
 */

/** The longest an unchanged export is left as it is: well inside the reader's one-day limit. */
export const REGISTER_EXPORT_MAX_AGE_MS = 60 * 60 * 1000;

/** One register row as the writer needs it. */
export interface RegisterExportRow {
  readonly tenantId: string;
  readonly kind: 'REAL' | 'DEMO';
}

/** What a tick did: a new export, the same one kept, or the register could not be read. */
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

/** Renders the export text, sorted by id. Refuses a duplicate id, which the reader would also refuse. */
export function renderRegisterExport(rows: readonly RegisterExportRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.tenantId < b.tenantId ? -1 : a.tenantId > b.tenantId ? 1 : 0));
  const seen = new Set<string>();
  const entries = sorted.map((row) => {
    if (seen.has(row.tenantId)) throw new Error('the register holds a duplicate tenant id');
    seen.add(row.tenantId);
    return { tenantId: row.tenantId, kind: row.kind === 'REAL' ? 'tenant' : 'demo' };
  });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** Replaces the file at `path` with `text`: temporary sibling, synced, renamed over, directory synced. */
export async function writeRegisterExportFile(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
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
 * register has changed since the last write, or when the last write is older than the
 * refresh age. A tick that cannot read the register writes nothing, so the last export
 * ages out and the reader holds.
 */
export function createRegisterExportWriter(options: RegisterExportWriterOptions): RegisterExportWriter {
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
