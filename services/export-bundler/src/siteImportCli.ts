/**
 * The entry point run inside a promoted site's container (`node site-import.cjs ...`). It reads the
 * site's built-in migration key through Ghost's own database connection, signs admin requests with
 * it in this process, and never prints, stores or passes the key on. Output is counts and the upload
 * map only. Any failure exits non-zero and names the step.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { markerFile, removeMediaNotIn } from './siteImportFiles.js';
import { SPOOL_DIR, spoolInto, spoolTarget, sweepSpool } from './siteImportSpool.js';
import { resetImport, ResetRefusedError } from './siteImportReset.js';
import { changeTimes, fileTimes, stateLine, tableHashes } from './siteImportState.js';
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

/** The knex table builder: query-builder calls only, no SQL text. */
type Table = Builder;
type InTransaction = (run: (trx: Table) => Promise<void>) => Promise<void>;

/** The rows the import writes, with the tables a reset empties: every member, and what the baseline does not name. */
const BASELINE_TABLES = ['posts', 'tags', 'newsletters', 'labels'] as const;

async function idsOf(table: Table, name: string): Promise<string[]> {
  return (await table(name).select('id')).map((row) => String(row.id));
}

type SiteDatabaseHere = SiteDatabase & {
  /** The newest change time of posts, members and settings, as each table holds it. */
  newestChange(): Promise<(Date | string | null | undefined)[]>;
  /** A hash of each table's whole content. */
  tableHashes(): Promise<Record<string, string>>;
};

function databaseOf(schema: string, inTransaction: InTransaction, table: Table): SiteDatabaseHere {
  return {
    async newestChange() {
      return [...(await changeTimes(table, schema)), ...(await fileTimes(CONTENT_DIR))];
    },
    async tableHashes() {
      return tableHashes(table, schema);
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
      const total = async (where: Record<string, unknown> | undefined): Promise<number> => {
        const query = table(where === undefined ? 'members' : 'posts');
        const found = await (where === undefined ? query : query.where(where)).count('* as n');
        return Number(found[0]?.n);
      };
      const members = await total(undefined);
      const posts = await total({ type: 'post' });
      const pages = await total({ type: 'page' });
      const owner = await table('users as u')
        .join('roles_users as ru', 'ru.user_id', 'u.id')
        .join('roles as r', 'r.id', 'ru.role_id')
        .where({ 'r.name': 'Owner' })
        .first('u.last_seen as seen');
      // No owner row, or one never seen, is refused by the guard: it is "not known".
      const ownerSignedIn = owner === undefined ? true : owner.seen !== null;
      return { members, posts, pages, ownerSignedIn };
    },
    async memberStates(): Promise<ActualMember[]> {
      const members = await table('members').select('id', 'email', 'status');
      const newsletterSlugs = new Map<string, string>(
        (await table('newsletters').select('id', 'slug')).map((row) => [
          String(row.id),
          String(row.slug),
        ])
      );
      const newsletters = new Map<string, string[]>();
      for (const row of await table('members_newsletters').select('member_id', 'newsletter_id')) {
        const id = String(row.member_id);
        const slug = newsletterSlugs.get(String(row.newsletter_id));
        if (slug !== undefined) newsletters.set(id, [...(newsletters.get(id) ?? []), slug]);
      }
      const tiers = new Map<string, string[]>();
      for (const row of await table('members_products as mp')
        .join('products as p', 'p.id', 'mp.product_id')
        .select('mp.member_id as member_id', 'p.name as name')) {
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
      return (await table('newsletters').select('id', 'slug')).map((row) => ({
        id: String(row.id),
        slug: String(row.slug),
      }));
    },
    async ownerId(): Promise<string> {
      const owner = await table('users as u')
        .join('roles_users as ru', 'ru.user_id', 'u.id')
        .join('roles as r', 'r.id', 'ru.role_id')
        .where({ 'r.name': 'Owner' })
        .first('u.id as id');
      if (typeof owner?.id !== 'string') throw new Error('no owner');
      return owner.id;
    },
    async counts() {
      const state = await this.siteState();
      return { posts: state.posts, pages: state.pages, members: state.members };
    },
    async readBack(): Promise<string> {
      return JSON.stringify({
        db: [
          {
            data: {
              posts: await table('posts').select('*'),
              tags: await table('tags').select('*'),
              settings: await table('settings').select('*'),
            },
          },
        ],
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
    const db = databaseOf(knex.client.database(), (run) => knex.transaction(run), knex);
    await resetImport(need(values, 'promotion'), {
      readMarker: () => marker.read(),
      writeMarker: (record) => marker.replace(record),
      removeMarker: () => marker.remove(),
      siteState: () => db.siteState(),
      counts: () => db.counts(),
      removeRows: async (baseline) => {
        const schema = knex.client.database();
        await knex.transaction(async (trx) => {
          const rows = trx;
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
    const db = databaseOf(knex.client.database(), (run) => knex.transaction(run), knex);
    process.stdout.write(
      stateLine(await db.counts(), await db.newestChange(), await db.tableHashes())
    );
  } finally {
    await knex.destroy();
  }
}

/** `--site-private`: `private` while nothing has used the site (its owner has never signed in), else `public`. */
async function privateMain(): Promise<void> {
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  try {
    const db = databaseOf(knex.client.database(), (run) => knex.transaction(run), knex);
    process.stdout.write((await db.siteState()).ownerSignedIn ? 'public\n' : 'private\n');
  } finally {
    await knex.destroy();
  }
}

interface KnexConnection extends Builder {
  client: { database(): string };
  transaction: (run: (trx: Table) => Promise<void>) => Promise<void>;
  destroy: () => Promise<void>;
}

async function main(): Promise<void> {
  const { mode, rest } = modeOf(process.argv.slice(2));
  const values = args(rest);
  // First, whatever a process that could not clean up after itself left behind.
  await sweepSpool(SPOOL_DIR);
  if (mode === 'reset') return resetMain(values);
  if (mode === 'state') return stateMain();
  if (mode === 'private') return privateMain();
  const siteUrl = need(values, 'site-url');
  const markerPath = need(values, 'marker');
  const given = need(values, 'bundle');
  // The file this run owns is chosen, and a stop made able to remove it, before a byte is copied.
  const regular = (await stat(given)).isFile();
  const bundlePath = regular ? given : spoolTarget(SPOOL_DIR);
  // A stop ends the process at once: the copy is removed first, and nothing further is written.
  const stopNow = (): void => {
    try {
      rmSync(bundlePath, { force: true });
    } finally {
      process.kill(process.pid, 'SIGKILL');
    }
  };
  process.once('SIGTERM', stopNow);
  process.once('SIGINT', stopNow);
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as KnexConnection;
  try {
    if (!regular) await spoolInto(given, bundlePath, SPOOL_DIR);
    const keyRow = await knex('api_keys as k')
      .join('integrations as i', 'i.id', 'k.integration_id')
      .where({ 'i.slug': MIGRATION_KEY_SLUG, 'k.type': 'admin' })
      .first('k.id as id', 'k.secret as secret');
    if (typeof keyRow?.id !== 'string' || typeof keyRow.secret !== 'string') {
      throw new Error('the migration key is not in the site');
    }
    // Signed per request: a token lives five minutes, and a run may take longer.
    const keyId: string = keyRow.id;
    const keySecret: string = keyRow.secret;
    const sign = () => adminToken(keyId, keySecret, Math.floor(Date.now() / 1000));
    const marker = markerFile(markerPath, CONTENT_DIR);
    const report = await runSiteImport({
      bundle: { file: bundlePath },
      db: databaseOf(knex.client.database(), (run) => knex.transaction(run), knex),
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
      // Only a file this run owns is removed: the host's `/dev/stdin` is never the path.
      () => rm(bundlePath, { force: true }),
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
