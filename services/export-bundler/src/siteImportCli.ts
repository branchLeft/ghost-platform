/**
 * The entry point run inside a promoted site's container (`node site-import.cjs ...`). It reads the
 * site's built-in migration key through Ghost's own database connection, signs admin requests with
 * it in this process, and never prints, stores or passes the key on. Output is counts and the upload
 * map only. Any failure exits non-zero and names the step.
 */
import { createRequire } from 'node:module';
import { open, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import crypto from 'node:crypto';
import { runSiteImport, type SiteDatabase, type SiteHttp } from './siteImportRunner.js';
import { SiteImportError, type SiteState } from './siteImportGuard.js';
import type { Uploader } from './promotionUpload.js';

const CORE = '/var/lib/ghost/current/core/server';
const GHOST_PORT = 2368;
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
        'usage: --site-url --media-base --demo-address --bundle --marker --reader --reader-stays --provisioned-staff'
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

/** Ghost's admin token, signed here as Ghost's own admin client does. The key id and secret stay in this process. */
function adminToken(id: string, secret: string): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = `${enc({ alg: 'HS256', typ: 'JWT', kid: id })}.${enc({ iat: now, exp: now + 300, aud: '/admin/' })}`;
  const sig = crypto
    .createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(head)
    .digest('base64url');
  return `Ghost ${head}.${sig}`;
}

function firstRow(rows: unknown): Rows[number] | undefined {
  const list = Array.isArray(rows) ? (rows[0] as unknown) : undefined;
  return Array.isArray(list) ? (list[0] as Rows[number] | undefined) : undefined;
}

function num(rows: unknown): number {
  const n = Number(firstRow(rows)?.n);
  return Number.isInteger(n) ? n : Number.NaN;
}

function databaseOf(raw: Raw): SiteDatabase {
  return {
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

function ghostRequest(
  siteUrl: string,
  token: string,
  method: string,
  path: string,
  body: Buffer,
  contentType: string
): Promise<{ status: number; text: string }> {
  const host = new URL(siteUrl).host;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: GHOST_PORT,
        method,
        path: `/ghost/api/admin${path}`,
        headers: {
          host,
          origin: `https://${host}`,
          'x-forwarded-proto': 'https',
          authorization: token,
          'content-type': contentType,
          'content-length': body.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function multipart(
  field: string,
  filename: string,
  mime: string,
  data: Buffer
): { body: Buffer; type: string } {
  const boundary = `----siteimport${crypto.randomBytes(8).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
  );
  return {
    body: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
};

function mimeOf(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

function httpOf(siteUrl: string, token: string): SiteHttp {
  const send = async (
    method: string,
    path: string,
    body: Buffer,
    type: string,
    expect: number[]
  ) => {
    const res = await ghostRequest(siteUrl, token, method, path, body, type);
    // The status only: a response body is never copied into an error.
    if (!expect.includes(res.status)) throw new Error(`ghost answered ${String(res.status)}`);
    return res;
  };
  const uploader: Uploader = async (request) => {
    const part = multipart(
      'file',
      request.filename,
      mimeOf(request.filename),
      Buffer.from(request.data)
    );
    const res = await ghostRequest(
      siteUrl,
      token,
      'POST',
      `/${request.route}/upload/`,
      part.body,
      part.type
    );
    if (res.status === 200 || res.status === 201) {
      const json = JSON.parse(res.text) as Record<string, { url?: unknown }[]>;
      const url = json[request.route]?.[0]?.url;
      if (typeof url !== 'string')
        return { ok: false, status: res.status, detail: 'no address', refusedByScanner: false };
      return { ok: true, url };
    }
    return {
      ok: false,
      status: res.status,
      detail: 'upload refused',
      refusedByScanner: res.status === 415,
    };
  };
  return {
    uploader,
    async importContent(bytes: Buffer) {
      const part = multipart('importfile', 'content.json', 'application/json', bytes);
      await send('POST', '/db/', part.body, part.type, [200, 201]);
    },
    async importMembersCsv(bytes: Buffer) {
      const part = multipart('membersfile', 'members.csv', 'text/csv', bytes);
      await send('POST', '/members/upload/', part.body, part.type, [200, 201]);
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
    const token = adminToken(keyRow.id, keyRow.secret);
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
    const readerStays = need(values, 'reader-stays');
    if (readerStays !== 'true' && readerStays !== 'false') {
      throw new Error('--reader-stays is true or false');
    }
    const report = await runSiteImport({
      bundle: await readFile(bundlePath),
      db: databaseOf((sql, bindings) => knex.raw(sql, bindings)),
      http: httpOf(siteUrl, token),
      marker,
      mediaBase: need(values, 'media-base'),
      demoAddress: need(values, 'demo-address'),
      reader: { address: need(values, 'reader'), stays: readerStays === 'true' },
      provisionedStaff: need(values, 'provisioned-staff')
        .split(',')
        .filter((a) => a !== ''),
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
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
