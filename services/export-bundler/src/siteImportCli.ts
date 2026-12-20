/**
 * The entry point run inside a promoted site's container (`node site-import.cjs ...`). It reads the
 * site's built-in migration key through Ghost's own database connection, signs admin requests with
 * it in this process, and never prints, stores or passes the key on. Output is counts and the upload
 * map only. Any failure exits non-zero and names the step.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { open, readFile, rm, stat } from 'node:fs/promises';
import { runSiteImport, type SiteDatabase } from './siteImportRunner.js';
import { SiteImportError, type SiteState } from './siteImportGuard.js';
import { adminToken, ghostSiteHttp } from './siteImportHttp.js';
import type { ActualMember } from './siteImportMembers.js';

const CORE = '/var/lib/ghost/current/core/server';
const MIGRATION_KEY_SLUG = 'self-serve-migration';

type Rows = Record<string, unknown>[];
type Raw = (sql: string, bindings?: unknown[]) => Promise<unknown>;

function args(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith('--') || value === undefined) {
      throw new Error(
        'usage: --site-url --media-base --demo-address --bundle --marker --reader --provisioned-staff (env BRANCHLEFT_READER_STAYS=true|false)'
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

function rowsOf(result: unknown): Rows {
  const list = Array.isArray(result) ? (result[0] as unknown) : undefined;
  return Array.isArray(list) ? (list as Rows) : [];
}

/** The owner's recorded ruling on the reader: `true` keeps it as a member, `false` leaves it out. */
function readerStays(): boolean {
  const value = process.env.BRANCHLEFT_READER_STAYS ?? '';
  if (value !== 'true' && value !== 'false') throw new Error('the reader ruling is not recorded');
  return value === 'true';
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
  insert(rows: Record<string, string>[]): Promise<unknown>;
};
type InTransaction = (run: (trx: Table) => Promise<void>) => Promise<void>;

function databaseOf(raw: Raw, inTransaction: InTransaction): SiteDatabase {
  return {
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
    async staffEmails(): Promise<string[]> {
      // Ghost's own system account is not staff; every other user row is.
      const rows = await raw("SELECT email FROM users WHERE slug <> 'ghost-internal'");
      const list = Array.isArray(rows) ? (rows[0] as unknown) : [];
      if (!Array.isArray(list)) throw new Error('the staff list could not be read');
      return (list as Rows).map((r) => String(r.email));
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

async function main(): Promise<void> {
  const values = args(process.argv.slice(2));
  const siteUrl = need(values, 'site-url');
  const bundlePath = need(values, 'bundle');
  const markerPath = need(values, 'marker');
  const requireGhost = createRequire(`${CORE}/index.js`);
  const knex = requireGhost('./data/db/connection.js') as {
    raw: Raw;
    transaction: (run: (trx: Table) => Promise<void>) => Promise<void>;
    destroy: () => Promise<void>;
  };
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
    const marker = {
      exists: async () => {
        try {
          await stat(markerPath);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      },
      writeExclusive: async () => {
        try {
          const handle = await open(markerPath, 'wx');
          await handle.sync();
          await handle.close();
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw error;
        }
      },
    };
    // A stop ends the process at once: nothing further is written, and the plaintext bundle is removed.
    const stopNow = (): void => {
      rm(bundlePath, { force: true })
        .catch(() => undefined)
        .finally(() => process.exit(1));
    };
    process.once('SIGTERM', stopNow);
    process.once('SIGINT', stopNow);
    const report = await runSiteImport({
      bundle: await readFile(bundlePath),
      db: databaseOf(
        (sql, bindings) => knex.raw(sql, bindings),
        (run) => knex.transaction(run)
      ),
      http: ghostSiteHttp({ siteUrl, sign }),
      marker,
      mediaBase: need(values, 'media-base'),
      demoAddress: need(values, 'demo-address'),
      reader: { address: need(values, 'reader'), stays: readerStays() },
      provisionedStaff: need(values, 'provisioned-staff')
        .split(',')
        .filter((a) => a !== ''),
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    // The plaintext bundle does not outlive the run, on success or failure.
    await rm(bundlePath, { force: true });
    await knex.destroy();
  }
}

main().catch((error: unknown) => {
  if (error instanceof SiteImportError) {
    process.stderr.write(`site import refused at ${error.step}: ${error.reason}\n`);
  } else {
    const name = error instanceof Error ? error.name : 'unknown failure';
    process.stderr.write(`site import failed: ${name}\n`);
  }
  process.exitCode = 1;
});
