/**
 * The entry point run inside a promoted site's container (`node site-import.cjs ...`). It reads the
 * site's built-in migration key through Ghost's own database connection, signs admin requests with
 * it in this process, and never prints, stores or passes the key on. Output is counts and the upload
 * map only. Any failure exits non-zero and names the step.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { markerFile, removeMediaNotIn } from './siteImportFiles.js';
import { resetImport, ResetRefusedError } from './siteImportReset.js';
import { SETTINGS_GHOST_WRITES_ITSELF, stateLine } from './siteImportState.js';
import { deleteRowsNotIn, type Builder } from './siteImportRows.js';
import { finishRun } from './siteImportCleanup.js';
import { runSiteImport, type SiteDatabase } from './siteImportRunner.js';
import { SiteImportError, type SiteState } from './siteImportGuard.js';
import { adminToken, ghostSiteHttp } from './siteImportHttp.js';
import type { ActualMember } from './siteImportMembers.js';

const CORE = '/var/lib/ghost/current/core/server';
const CONTENT_DIR = '/var/lib/ghost/content';
const DEFAULT_MARKER = `${CONTENT_DIR}/data/site-import.marker`;
const MIGRATION_KEY_SLUG = 'self-serve-migration';

type Rows = Record<string, unknown>[];
type Raw = (sql: string, bindings?: unknown[]) => Promise<unknown>;

/** The mode a call asks for: the host's verbs are flags, and a call with none is the import. */
const MODES = { '--reset': 'reset', '--site-state': 'state', '--site-private': 'private' } as const;
type Mode = 'import' | (typeof MODES)[keyof typeof MODES];

function modeOf(argv: readonly string[]): { mode: Mode; rest: readonly string[] } {
  const first = argv[0] as keyof typeof MODES | undefined;
  return first !== undefined && first in MODES
    ? { mode: MODES[first], rest: argv.slice(1) }
    : { mode: 'import', rest: argv };
}

function args(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith('--') || value === undefined) {
      throw new Error(
        'usage: [--reset --promotion ID | --site-state | --site-private] | --site-url --media-base --demo-address --bundle --marker [--promotion ID] [--settle-seconds]'
      );
    }
    out.set(name.slice(2), value);
  }
  return out;
}

function need(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined || value === '') throw new Error(`missing --${name}`);
  return value;
}

/** The time Ghost's background imports are given: 15 minutes unless the caller names fewer seconds. */
function settleOf(seconds: string | undefined): {
  settle?: { timeoutMs: number; intervalMs: number };
} {
  if (seconds === undefined) return {};
  const n = Number(seconds);
  if (!Number.isInteger(n) || n < 1) throw new Error('--settle-seconds is not a whole number');
  return { settle: { timeoutMs: n * 1000, intervalMs: 1000 } };
}

function rowsOf(result: unknown): Rows {
  const list = Array.isArray(result) ? (result[0] as unknown) : undefined;
  return Array.isArray(list) ? (list as Rows) : [];
}

function firstRow(rows: unknown): Rows[number] | undefined {
  const list = Array.isArray(rows) ? (rows[0] as unknown) : undefined;
  return Array.isArray(list) ? (list[0] as Rows[number] | undefined) : undefined;
}

function num(rows: unknown): number {
  const n = Number(firstRow(rows)?.n);
  return Number.isInteger(n) ? n : Number.NaN;
}

/** The knex table builder: only the calls the newsletter write makes. */
type Table = (name: string) => {
  whereIn(column: string, values: string[]): { del(): Promise<unknown> };
  whereNotIn(column: string, values: string[]): { del(): Promise<unknown> };
  select(column: string): Promise<Record<string, unknown>[]>;
  del(): Promise<unknown>;
  insert(rows: Record<string, string>[]): Promise<unknown>;
};
type InTransaction = (run: (trx: Table) => Promise<void>) => Promise<void>;

/** The rows the import writes, with the tables a reset empties: every member, and what the baseline does not name. */
const BASELINE_TABLES = ['posts', 'tags', 'newsletters', 'labels'] as const;

async function idsOf(table: Table, name: string): Promise<string[]> {
  return (await table(name).select('id')).map((row) => String(row.id));
}

type SiteDatabaseHere = SiteDatabase & {
  /** The newest change time of posts, members and settings, as each table holds it. */
  newestChange(): Promise<(Date | string | null | undefined)[]>;
};

function databaseOf(raw: Raw, inTransaction: InTransaction, table: Table): SiteDatabaseHere {
  return {
    async newestChange() {
      const query = table as unknown as Builder;
      const times = [
        await query('posts').max('updated_at as t'),
        await query('members').max('updated_at as t'),
        await query('settings')
          .whereNotIn('key', SETTINGS_GHOST_WRITES_ITSELF)
          .max('updated_at as t'),
      ];
      return times.map((rows) => rows[0]?.t as Date | string | null | undefined);
    },
    async rowBaseline() {
      return {
        posts: await idsOf(table, 'posts'),
        tags: await idsOf(table, 'tags'),
        newsletters: await idsOf(table, 'newsletters'),
        labels: await idsOf(table, 'labels'),
      };
    },
    async setMemberNewsletters(assignments): Promise<void> {
      await inTransaction(async (trx) => {
        const members = assignments.map((a) => a.memberId);
        for (let i = 0; i < members.length; i += 500) {
          await trx('members_newsletters')
            .whereIn('member_id', members.slice(i, i + 500))
            .del();
        }
        const rows = assignments.flatMap((a) =>
          a.newsletterIds.map((newsletter) => ({
            id: randomBytes(12).toString('hex'),
            member_id: a.memberId,
            newsletter_id: newsletter,
          }))
        );
        for (let i = 0; i < rows.length; i += 500) {
          await trx('members_newsletters').insert(rows.slice(i, i + 500));
        }
      });
    },
    async siteState(): Promise<SiteState> {
      const members = num(await raw('SELECT COUNT(*) AS n FROM members'));
      const posts = num(await raw("SELECT COUNT(*) AS n FROM posts WHERE type = 'post'"));
      const pages = num(await raw("SELECT COUNT(*) AS n FROM posts WHERE type = 'page'"));
      const owner = firstRow(
        await raw(
          "SELECT u.last_seen AS seen FROM users u JOIN roles_users ru ON ru.user_id = u.id JOIN roles r ON r.id = ru.role_id WHERE r.name = 'Owner' LIMIT 1"
        )
      );
      // No owner row, or one never seen, is refused by the guard: it is "not known".
      const ownerSignedIn = owner === undefined ? true : owner.seen !== null;
      return { members, posts, pages, ownerSignedIn };
    },
    async memberStates(): Promise<ActualMember[]> {
      const members = rowsOf(await raw('SELECT id, email, status FROM members'));
      const newsletterSlugs = new Map<string, string>(
        rowsOf(await raw('SELECT id, slug FROM newsletters')).map((row) => [
          String(row.id),
          String(row.slug),
        ])
      );
      const newsletters = new Map<string, string[]>();
      for (const row of rowsOf(
        await raw('SELECT member_id, newsletter_id FROM members_newsletters')
      )) {
        const id = String(row.member_id);
        const slug = newsletterSlugs.get(String(row.newsletter_id));
        if (slug !== undefined) newsletters.set(id, [...(newsletters.get(id) ?? []), slug]);
      }
      const tiers = new Map<string, string[]>();
      for (const row of rowsOf(
        await raw(
          'SELECT mp.member_id AS member_id, p.name AS name FROM members_products mp JOIN products p ON p.id = mp.product_id'
        )
      )) {
        const id = String(row.member_id);
        tiers.set(id, [...(tiers.get(id) ?? []), String(row.name)]);
      }
      return members.map((row) => {
        const id = String(row.id);
        return {
          id,
          email: String(row.email),
          comped: row.status === 'comped',
          tiers: tiers.get(id) ?? [],
          newsletters: newsletters.get(id) ?? [],
        };
      });
    },
    async newsletterRows(): Promise<{ id: string; slug: string }[]> {
      return rowsOf(await raw('SELECT id, slug FROM newsletters')).map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
      }));
    },
    async ownerId(): Promise<string> {
      const owner = firstRow(
        await raw(
          "SELECT u.id AS id FROM users u JOIN roles_users ru ON ru.user_id = u.id JOIN roles r ON r.id = ru.role_id WHERE r.name = 'Owner' LIMIT 1"
        )
      );
      if (typeof owner?.id !== 'string') throw new Error('no owner');
      return owner.id;
    },
    async counts() {
      const state = await this.siteState();
      return { posts: state.posts, pages: state.pages, members: state.members };
    },
    async readBack(): Promise<string> {
      const posts = await raw('SELECT * FROM posts');
      const tags = await raw('SELECT * FROM tags');
      const settings = await raw('SELECT * FROM settings');
      const rows = (r: unknown) => (Array.isArray(r) ? (r[0] as unknown) : []);
      return JSON.stringify({
        db: [{ data: { posts: rows(posts), tags: rows(tags), settings: rows(settings) } }],
      });
    },
  };
}

/** `--reset --promotion ID`: empties the earlier import of this site; exit 0 when the site waits for an import again. */
async function resetMain(values: Map<string, string>): Promise<void> {
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  const marker = markerFile(values.get('marker') ?? DEFAULT_MARKER, CONTENT_DIR);
  try {
    const db = databaseOf(
      (sql, bindings) => knex.raw(sql, bindings),
      (run) => knex.transaction(run),
      knex as unknown as Table
    );
    await resetImport(need(values, 'promotion'), {
      readMarker: () => marker.read(),
      writeMarker: (record) => marker.replace(record),
      removeMarker: () => marker.remove(),
      siteState: () => db.siteState(),
      counts: () => db.counts(),
      removeRows: async (baseline) => {
        const schema = String(firstRow(await knex.raw('SELECT DATABASE() AS n'))?.n);
        await knex.transaction(async (trx) => {
          const rows = trx as unknown as Builder;
          await deleteRowsNotIn(rows, schema, 'members', []);
          for (const name of BASELINE_TABLES) {
            await deleteRowsNotIn(rows, schema, name, baseline[name]);
          }
        });
      },
      removeFiles: (baseline) => removeMediaNotIn(CONTENT_DIR, baseline.files),
    });
  } finally {
    await knex.destroy();
  }
}

/** `--site-state`: the counts and newest change time the host compares with the import's record. */
async function stateMain(): Promise<void> {
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  try {
    const db = databaseOf(
      (sql, bindings) => knex.raw(sql, bindings),
      (run) => knex.transaction(run),
      knex as unknown as Table
    );
    process.stdout.write(stateLine(await db.counts(), await db.newestChange()));
  } finally {
    await knex.destroy();
  }
}

/** `--site-private`: `private` while nothing has used the site (its owner has never signed in), else `public`. */
async function privateMain(): Promise<void> {
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  try {
    const db = databaseOf(
      (sql, bindings) => knex.raw(sql, bindings),
      (run) => knex.transaction(run),
      knex as unknown as Table
    );
    process.stdout.write((await db.siteState()).ownerSignedIn ? 'public\n' : 'private\n');
  } finally {
    await knex.destroy();
  }
}

/**
 * The bundle as a regular file. The host pipes it in on standard input (`/dev/stdin`), which cannot be
 * read as a stream with a size: it is copied once into a private file inside the container, which the
 * run removes. A bundle that is already a regular file is read where it is.
 */
async function bundleFile(path: string): Promise<{ path: string; remove: string | undefined }> {
  const info = await stat(path);
  if (info.isFile()) return { path, remove: path };
  const copy = join(tmpdir(), `site-import-${randomBytes(8).toString('hex')}.tar`);
  await pipeline(createReadStream(path), createWriteStream(copy, { mode: 0o600 }));
  return { path: copy, remove: copy };
}

interface KnexConnection {
  raw: Raw;
  transaction: (run: (trx: Table) => Promise<void>) => Promise<void>;
  destroy: () => Promise<void>;
}

async function main(): Promise<void> {
  const { mode, rest } = modeOf(process.argv.slice(2));
  const values = args(rest);
  if (mode === 'reset') return resetMain(values);
  if (mode === 'state') return stateMain();
  if (mode === 'private') return privateMain();
  const siteUrl = need(values, 'site-url');
  const markerPath = need(values, 'marker');
  const given = need(values, 'bundle');
  const spooled = await bundleFile(given);
  const bundlePath = spooled.path;
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  try {
    const keyRow = firstRow(
      await knex.raw(
        'SELECT k.id AS id, k.secret AS secret FROM api_keys k JOIN integrations i ON i.id = k.integration_id WHERE i.slug = ? AND k.type = ? LIMIT 1',
        [MIGRATION_KEY_SLUG, 'admin']
      )
    ) as { id?: unknown; secret?: unknown } | undefined;
    if (typeof keyRow?.id !== 'string' || typeof keyRow.secret !== 'string') {
      throw new Error('the migration key is not in the site');
    }
    // Signed per request: a token lives five minutes, and a run may take longer.
    const keyId: string = keyRow.id;
    const keySecret: string = keyRow.secret;
    const sign = () => adminToken(keyId, keySecret, Math.floor(Date.now() / 1000));
    const marker = markerFile(markerPath, CONTENT_DIR);
    // A stop ends the process at once: nothing further is written, and the plaintext bundle is removed.
    const stopNow = (): void => {
      rm(bundlePath, { force: true })
        .catch(() => undefined)
        .finally(() => process.exit(1));
    };
    process.once('SIGTERM', stopNow);
    process.once('SIGINT', stopNow);
    const report = await runSiteImport({
      bundle: { file: bundlePath },
      db: databaseOf(
        (sql, bindings) => knex.raw(sql, bindings),
        (run) => knex.transaction(run),
        knex as unknown as Table
      ),
      http: ghostSiteHttp({ siteUrl, sign }),
      marker,
      identity: { promotion: values.get('promotion') ?? null },
      mediaBase: need(values, 'media-base'),
      demoAddress: need(values, 'demo-address'),
      ...settleOf(values.get('settle-seconds')),
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    // The plaintext bundle does not outlive the run, on success or failure.
    await finishRun(
      async () => {
        // Only a file this run owns is removed: the host's `/dev/stdin` is not one.
        await rm(spooled.remove ?? bundlePath, { force: true });
      },
      () => knex.destroy()
    );
  }
}

main().catch((error: unknown) => {
  if (error instanceof ResetRefusedError) {
    process.stderr.write(`refused: ${error.reason}\n`);
    process.exitCode = 2;
    return;
  }
  if (error instanceof SiteImportError) {
    process.stderr.write(`site import refused at ${error.step}: ${error.reason}\n`);
  } else {
    const name = error instanceof Error ? error.name : 'unknown failure';
    process.stderr.write(`site import failed: ${name}\n`);
  }
  process.exitCode = 1;
});
