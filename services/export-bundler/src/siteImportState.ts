/**
 * What the host compares with the import's record, read-only: the counts of posts, pages and members,
 * the newest change time in every table and every uploaded or theme file, and a hash of each table's
 * content. Fixed words, numbers and hashes, no content.
 */
import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContentCounts } from './bundleReader.js';
import type { Builder } from './siteImportRows.js';

/**
 * Every table counts, because anything a person can change is a use of the site. Only these are left
 * out, by name: tables Ghost writes itself with nobody there (see the idle image test, which shows
 * what Ghost wrote in a start, a restart and a long idle spell, and fails on anything not named here).
 */
export const TABLES_GHOST_WRITES_ITSELF: readonly string[] = [
  // Ghost's milestone job writes a row here on a timer it sets at boot (a random 0 to 3 days, see
  // ghost/core/server/services/milestones/service.js in Ghost 6.78.0), with nobody at the site.
  'milestones',
];

/** The columns that say when a row was made or last touched, by a person or by a visitor's sign-in. */
export const CHANGE_COLUMNS: readonly string[] = [
  'created_at',
  'updated_at',
  'last_seen',
  'last_seen_at',
];

/** Where uploads and themes live under the content folder. A file's own time counts as a change. */
export const FILE_FOLDERS: readonly string[] = ['images', 'media', 'files', 'themes'];

type Time = Date | string | null | undefined;

/** The base tables of the site's own database, less those left out. */
async function tablesThatCount(
  db: Builder,
  schema: string,
  leftOut: readonly string[]
): Promise<string[]> {
  const rows = await db('information_schema.TABLES')
    .where({ TABLE_SCHEMA: schema, TABLE_TYPE: 'BASE TABLE' })
    .select('TABLE_NAME');
  return rows
    .map((row) => String(row.TABLE_NAME))
    .filter((name) => !leftOut.includes(name))
    .sort();
}

/** The newest time in every table that counts, one value per time column, as the database holds them. */
export async function changeTimes(
  db: Builder,
  schema: string,
  leftOut: readonly string[] = TABLES_GHOST_WRITES_ITSELF
): Promise<Time[]> {
  const counted = await tablesThatCount(db, schema, leftOut);
  const columns = await db('information_schema.COLUMNS')
    .where({ TABLE_SCHEMA: schema })
    .whereIn('COLUMN_NAME', CHANGE_COLUMNS)
    .whereIn('DATA_TYPE', ['datetime', 'timestamp'])
    .select('TABLE_NAME', 'COLUMN_NAME');
  const times: Time[] = [];
  for (const row of columns) {
    const table = String(row.TABLE_NAME);
    if (!counted.includes(table)) continue;
    const found = await db(table).max(`${String(row.COLUMN_NAME)} as t`);
    times.push(found[0]?.t as Time);
  }
  return times;
}

/** The modification time of every file under the upload and theme folders (a folder's own time is not a file). */
export async function fileTimes(
  contentDir: string,
  folders: readonly string[] = FILE_FOLDERS
): Promise<Date[]> {
  const times: Date[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) times.push((await stat(path)).mtime);
    }
  };
  for (const folder of folders) await walk(join(contentDir, folder));
  return times;
}

/**
 * One hash of the whole content of each table that counts, so a use that leaves no time behind (a
 * reader's unsubscribe, a tag taken off a post, a removed row) still shows. Rows are read in pages in
 * a fixed order and the values are written as text, so the same rows always give the same hash.
 */
export async function tableHashes(
  db: Builder,
  schema: string,
  leftOut: readonly string[] = TABLES_GHOST_WRITES_ITSELF
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const table of await tablesThatCount(db, schema, leftOut)) {
    const columns = (
      await db('information_schema.COLUMNS')
        .where({ TABLE_SCHEMA: schema, TABLE_NAME: table })
        .orderBy('ORDINAL_POSITION')
        .select('COLUMN_NAME')
    ).map((row) => String(row.COLUMN_NAME));
    const hash = createHash('sha256');
    for (let offset = 0; ; offset += PAGE) {
      let query = db(table).select(...columns);
      for (const column of columns) query = query.orderBy(column);
      const rows = await query.limit(PAGE).offset(offset);
      for (const row of rows) hash.update(`${JSON.stringify(columns.map((c) => row[c]))}\n`);
      if (rows.length < PAGE) break;
    }
    hashes[table] = hash.digest('hex');
  }
  return hashes;
}

const PAGE = 1000;

export interface SiteStateReport {
  readonly counts: ContentCounts;
  /** The newest change time, with its offset, or null when nothing carries one. */
  readonly newest: string | null;
  /** A hash of each table's whole content, by table name, for the uses that leave no time. */
  readonly hashes: Readonly<Record<string, string>>;
}

/** The newest of the given times, as ISO text with a numeric offset (the host reads it with `fromisoformat`). */
export function newestOf(times: readonly (Date | string | null | undefined)[]): string | null {
  let newest: number | undefined;
  for (const time of times) {
    if (time === null || time === undefined) continue;
    const at = time instanceof Date ? time.getTime() : Date.parse(`${time.replace(' ', 'T')}Z`);
    if (Number.isNaN(at)) continue;
    if (newest === undefined || at > newest) newest = at;
  }
  return newest === undefined ? null : new Date(newest).toISOString().replace('Z', '+00:00');
}

export function stateLine(
  counts: ContentCounts,
  times: readonly (Date | string | null | undefined)[],
  hashes: Readonly<Record<string, string>> = {}
): string {
  const report: SiteStateReport = {
    counts: { posts: counts.posts, pages: counts.pages, members: counts.members },
    newest: newestOf(times),
    hashes,
  };
  return `${JSON.stringify(report)}\n`;
}
