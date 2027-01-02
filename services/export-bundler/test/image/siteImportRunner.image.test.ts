// Runs the shipped promotion import runner (/opt/branchleft/export-bundler/site-import.cjs, built
// into the image by the Dockerfile) inside a real Ghost container on MySQL, against a bundle that
// carries posts, a page, a tag, an image and members. Proves: the bundle arrives whole, a second
// run is refused, and the output holds no migration key.
//
// Usage: IMAGE=ghost-platform:ci node --test test/image/siteImportRunner.image.test.ts
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import netModule from 'node:net';
import http from 'node:http';
import zlib from 'node:zlib';
import { docker, reservePort } from '../../../../test/test-support/image-harness.mjs';
import { GhostAdmin } from '../../../../test/test-support/ghost-admin.mjs';
import { GhostContainer } from '../../../../test/test-support/ghost-container.mjs';
import { TABLES_GHOST_WRITES_ITSELF } from '../../src/siteImportState.ts';

/** A plain ustar archive of regular files: the test does not import the package's TypeScript modules at run time. */
function tarOf(entries: { name: string; data: string | Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { name, data } of entries) {
    const body = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(1_700_000_000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

const RUN = crypto.randomBytes(4).toString('hex');
const LABEL = `branchleft.agent=site-import-image-test-${RUN}`;
const SITE_URL = 'https://tenant.example.test';
const DEMO = 'https://demo.example.test/';
const RUNNER = '/opt/branchleft/export-bundler/site-import.cjs';
const OWNER_EMAIL = 'owner-site-import@example.test';
const READER = 'reader-one@example.test';
const PASSWORD = `Pw-${crypto.randomBytes(12).toString('hex')}`;
const MARKER = '/var/lib/ghost/content/data/site-import.marker';

/**
 * A mail server that accepts everything and keeps what it was asked to send: the proof that the import
 * sends nobody an email. Ghost reaches it through the Docker host; `recipients` lists every RCPT.
 */
const mailSink = {
  port: 0,
  recipients: [] as string[],
  connections: 0,
  server: netModule.createServer(),
};
mailSink.server.on('connection', (socket) => {
  mailSink.connections += 1;
  let inData = false;
  let buffer = '';
  socket.write('220 sink ESMTP\r\n');
  socket.on('error', () => undefined);
  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    for (;;) {
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end === -1) return;
        buffer = buffer.slice(end + 5);
        inData = false;
        socket.write('250 queued\r\n');
        continue;
      }
      const eol = buffer.indexOf('\r\n');
      if (eol === -1) return;
      const line = buffer.slice(0, eol);
      buffer = buffer.slice(eol + 2);
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') socket.write('250 sink\r\n');
      else if (verb === 'RCPT') {
        mailSink.recipients.push(line);
        socket.write('250 ok\r\n');
      } else if (verb === 'DATA') {
        inData = true;
        socket.write('354 go\r\n');
      } else if (verb === 'QUIT') {
        socket.end('221 bye\r\n');
      } else socket.write('250 ok\r\n');
    }
  });
});

/**
 * Ghost's bulk email (newsletters) goes to its Mailgun-shaped route, not SMTP. This sink takes every
 * request on it and keeps the request line: the proof that a newsletter was sent. Nothing is delivered
 * to anyone; the test's addresses are example.test and the route is local.
 */
async function startBulkSink(): Promise<{ port: number; requests: string[]; close: () => void }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method ?? ''} ${req.url ?? ''}`);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"<sink@sink.example.test>","message":"Queued"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = (server.address() as netModule.AddressInfo).port;
  return { port, requests, close: () => server.close() };
}

const names: string[] = [];

function png(): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 77]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The bundle a promotion carries: two posts, one page, one tag, one image, two members. */
function bundle(badMember = false, scheduledDue?: string): Buffer {
  const image = png();
  const id = () => crypto.randomBytes(12).toString('hex');
  const at = '2026-11-01T00:00:00.000Z';
  const tag = { id: id(), name: 'Local', slug: 'local', created_at: at, updated_at: at };
  const post = (title: string, html: string, type: string) => ({
    id: id(),
    title,
    slug: title.toLowerCase().replace(/\s+/g, '-'),
    status: 'published',
    type,
    visibility: 'public',
    html,
    lexical: null,
    created_at: at,
    updated_at: at,
    published_at: at,
  });
  const posts = [
    post(
      'First Story',
      '<p>one</p><img src="__GHOST_URL__/content/images/2026/11/hero.png">',
      'post'
    ),
    post('Second Story', '<p>two</p>', 'post'),
    post('About Us', '<p>page</p>', 'page'),
  ];
  if (scheduledDue !== undefined) {
    // Second Story is a scheduled post with a newsletter, due at scheduledDue.
    posts[1] = {
      ...posts[1]!,
      status: 'scheduled',
      published_at: scheduledDue,
      newsletter_id: 'src-weekly',
      email_recipient_filter: 'all',
    } as (typeof posts)[number];
  }
  const newsletters =
    scheduledDue === undefined ? [] : [{ id: 'src-weekly', slug: 'weekly', name: 'Weekly' }];
  const postTags = [{ post_id: posts[0]!.id, tag_id: tag.id }];
  // The demo's own staff: its Owner, three extra staff and the support identity. None may arrive.
  const demoOwner = id();
  const staff = [id(), id(), id()];
  const support = id();
  const users = [
    { id: demoOwner, email: 'demo-owner@example.test', slug: 'demo-owner' },
    ...staff.map((u, i) => ({
      id: u,
      email: `staff-${String(i)}@example.test`,
      slug: `staff-${String(i)}`,
    })),
    { id: support, email: 'support-identity@example.test', slug: 'support-identity' },
  ];
  // One real role, Administrator, held by every demo staff login.
  const adminRole = {
    id: id(),
    name: 'Administrator',
    description: 'Administrators',
    created_at: at,
    updated_at: at,
  };
  const rolesUsers = users.map((u) => ({ id: id(), user_id: u.id, role_id: adminRole.id }));
  for (const p of posts) (p as Record<string, unknown>).created_by = demoOwner;
  // The first post and the page have a demo author; the second post has no author row in the export.
  const postsAuthors = [
    { id: id(), post_id: posts[0]!.id, author_id: staff[0], sort_order: 0 },
    { id: id(), post_id: posts[2]!.id, author_id: staff[1], sort_order: 0 },
  ];
  const content = {
    db: [
      {
        meta: { exported_on: 1, version: '6.0.0' },
        data: {
          posts,
          tags: [tag],
          posts_tags: postTags,
          newsletters,
          users,
          roles: [adminRole],
          roles_users: rolesUsers,
          posts_authors: postsAuthors,
        },
      },
    ],
  };
  const subscribedTo = () =>
    scheduledDue === undefined ? [] : [{ status: 'active', newsletter: { id: 'src-weekly' } }];
  const members = [
    {
      id: id(),
      email: 'reader-one@example.test',
      name: 'Reader One',
      tiers: [],
      subscriptions: subscribedTo(),
    },
    {
      id: id(),
      email: badMember ? 'not-an-address' : 'reader-two@example.test',
      name: 'Reader Two',
      tiers: [],
      subscriptions: subscribedTo(),
    },
  ];
  const sha256 = crypto.createHash('sha256').update(image).digest('hex');
  const manifest = {
    complete: true,
    extensions: [
      {
        name: 'members_and_subscriptions',
        status: 'complete',
        expected: 2,
        present: 2,
        notes: [],
        info: [],
      },
    ],
    mediaFiles: {
      files: [
        { path: 'content/images/2026/11/hero.png', size: image.length, sha256, status: 'carried' },
      ],
    },
  };
  const csv =
    [
      'id,email,name,note,subscribed_to_emails,complimentary_plan,labels,tiers,created_at',
      ...members.map((m) => `${m.id},${m.email},${m.name},,true,,,,${at}`),
    ].join('\n') + '\n';
  return tarOf([
    { name: 'content_and_settings.json', data: JSON.stringify(content) },
    { name: 'members.json', data: JSON.stringify({ members }) },
    { name: 'members.csv', data: csv },
    { name: 'post_analytics.csv', data: 'post_id,visits\n' },
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'content/images/2026/11/hero.png', data: image },
  ]);
}

/** One MySQL and one Ghost on it, on their own network, set up as the owner step leaves a site. */
interface Site {
  readonly container: GhostContainer;
  readonly mysql: string;
  readonly dbRoot: string;
  /** The owner's own session, for doing what a person does to the site. */
  readonly admin: GhostAdmin;
  /**
   * What the host does just before the site's address opens: a restart with the real mail transport,
   * on the same database and content. The address answers 503, as the edge does, until `open`.
   */
  readonly releaseMail: () => Promise<{ container: GhostContainer; open: () => void }>;
}

/**
 * A knex expression run inside the site's container, on Ghost's own database connection (the same one
 * the runner reads through). Returns the expression's value as text. No SQL string is written here.
 */
function ghostQuery(site: Site, expression: string): string {
  const script = [
    "const r = require('module').createRequire('/var/lib/ghost/current/package.json');",
    "const k = r('/var/lib/ghost/current/core/server/data/db/connection.js');",
    `(async () => { const out = await (${expression}); process.stdout.write(String(out) + '\\n'); await k.destroy(); })()`,
    '.catch((e) => { console.error(e.message); process.exit(1); });',
  ].join(' ');
  const out = spawnSync('docker', ['exec', site.container.name, 'node', '-e', script], {
    encoding: 'utf8',
  });
  if (out.status !== 0) throw new Error(`ghost query failed with status ${String(out.status)}`);
  return out.stdout.trim();
}

/** The runner, run in the site's container. Returns exit status and both streams. */
function runRunner(site: Site, bundlePath: string, extra: string[] = [], readerStays = false) {
  return spawnSync(
    'docker',
    [
      'exec',
      '-e',
      `BRANCHLEFT_READER_STAYS=${readerStays ? 'true' : 'false'}`,
      site.container.name,
      'node',
      RUNNER,
      '--site-url',
      SITE_URL,
      '--media-base',
      `${SITE_URL}/content`,
      '--demo-address',
      DEMO,
      '--bundle',
      bundlePath,
      '--marker',
      MARKER,
      ...extra,
      '--reader',
      READER,
      '--provisioned-staff',
      OWNER_EMAIL,
    ],
    { encoding: 'utf8', timeout: 900_000 }
  );
}

const PROMOTION = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';

/** The promotion an import is for, as the host names it. */
function identityArgs(): string[] {
  return ['--promotion', PROMOTION];
}

/** The reset, run in the site's container as the host runs it: flags only, nothing on standard input. */
function runReset(site: Site, promotion: string) {
  return spawnSync(
    'docker',
    ['exec', site.container.name, 'node', RUNNER, '--reset', '--promotion', promotion],
    { encoding: 'utf8', timeout: 300_000 }
  );
}

/** The state the host compares with the import's record: counts and the newest change time. */
interface StateReport {
  counts: Record<string, number>;
  newest: string | null;
  hashes: Record<string, string>;
}

function runState(site: Site): StateReport {
  const out = spawnSync('docker', ['exec', site.container.name, 'node', RUNNER, '--site-state'], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(out.status, 0, `the state was read: ${out.stderr}`);
  return JSON.parse(out.stdout) as StateReport;
}

function count(site: Site, table: string, where = '{}'): string {
  return ghostQuery(
    site,
    `k('${table}').where(${where}).count({ n: '*' }).then((r) => Number(r[0].n))`
  );
}

const FILES_ON_DISK =
  "'find /var/lib/ghost/content/images /var/lib/ghost/content/media /var/lib/ghost/content/files -type f 2>/dev/null | wc -l'";

async function waitForMysql(name: string, dbRoot: string): Promise<void> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const ping = spawnSync(
      'docker',
      ['exec', name, 'mysqladmin', 'ping', '-h127.0.0.1', '-uroot', `-p${dbRoot}`, '--silent'],
      { encoding: 'utf8' }
    );
    if (ping.status === 0) return;
    if (Date.now() > deadline) throw new Error('MySQL did not become ready');
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Node, in the site's container: https on the site's own name, passed on to Ghost as the edge does. */
const FRONT = `
const fs = require('node:fs'), http = require('node:http'), https = require('node:https');
https.createServer({ key: fs.readFileSync('/tmp/front.key'), cert: fs.readFileSync('/tmp/front.crt') }, (req, res) => {
  if (fs.existsSync('/tmp/front.closed')) return res.writeHead(503).end('No site is served at this name.');
  const headers = { ...req.headers, 'x-forwarded-proto': 'https' };
  const up = http.request({ host: '127.0.0.1', port: 2368, method: req.method, path: req.url, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { res.statusCode = 502; res.end(); });
  req.pipe(up);
}).listen(443);`;

/** A one-day certificate for the site's name, which only this run's containers trust. */
function frontCertificate(): { key: string; crt: string } {
  const dir = mkdtempSync(join(tmpdir(), 'site-front-'));
  const [key, crt] = [join(dir, 'front.key'), join(dir, 'front.crt')];
  const host = new URL(SITE_URL).host;
  const made = spawnSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${host}`],
      ...['-addext', `subjectAltName=DNS:${host}`, '-keyout', key, '-out', crt],
    ],
    { encoding: 'utf8' }
  );
  assert.equal(made.status, 0, `no certificate for the site's front: ${made.stderr}`);
  chmodSync(crt, 0o644);
  return { key, crt };
}

/**
 * `ownFront` lets the site reach itself at its public address, as a real one does through the edge.
 * `mail` is the transport it starts with: `stub` is a site made for a move, whose mail is held.
 */
async function startSite(
  tag: string,
  memory?: string,
  extraEnv: readonly string[] = [],
  { ownFront = false, mail = 'SMTP' }: { ownFront?: boolean; mail?: 'SMTP' | 'stub' } = {}
): Promise<Site> {
  if (mailSink.port === 0) {
    await new Promise<void>((resolve) => mailSink.server.listen(0, '0.0.0.0', resolve));
    mailSink.server.unref();
    mailSink.port = (mailSink.server.address() as netModule.AddressInfo).port;
  }
  const id = `${RUN}-${tag}`;
  const net = `site-import-net-${id}`;
  const mysqlName = `site-import-mysql-${id}`;
  const dbRoot = crypto.randomBytes(12).toString('hex');
  const dbPassword = crypto.randomBytes(12).toString('hex');
  docker('network', 'create', net);
  names.push(net);
  docker(
    'run',
    '-d',
    '--name',
    mysqlName,
    '--network',
    net,
    '--label',
    LABEL,
    '-e',
    `MYSQL_ROOT_PASSWORD=${dbRoot}`,
    '-e',
    'MYSQL_DATABASE=ghost',
    '-e',
    'MYSQL_USER=ghost',
    '-e',
    `MYSQL_PASSWORD=${dbPassword}`,
    'mysql:8.0'
  );
  names.push(mysqlName);
  await waitForMysql(mysqlName, dbRoot);

  const port = await reservePort();
  const front = ownFront ? frontCertificate() : undefined;
  const create = (name: string, transport: string, ...more: string[]) => {
    docker(
      'create',
      ...more,
      ...(memory === undefined ? [] : ['--memory', memory, '--memory-swap', memory]),
      '--name',
      name,
      '--network',
      net,
      '--label',
      LABEL,
      '-p',
      `127.0.0.1:${port}:2368`,
      '-e',
      `url=${SITE_URL}`,
      '-e',
      'database__client=mysql2',
      '-e',
      `database__connection__host=${mysqlName}`,
      '-e',
      'database__connection__user=ghost',
      '-e',
      `database__connection__password=${dbPassword}`,
      '-e',
      'database__connection__database=ghost',
      '-e',
      'privacy__useUpdateCheck=false',
      '-e',
      // Log to stdout only, as production does (render-core sets the same). The image bakes in
      // ["file","stdout"]; with the file transport on, Ghost's bunyan rotates production.error.log
      // and a runner exec'd into the same container can have that file renamed away underneath it.
      'logging__transports=["stdout"]',
      '-e',
      `mail__transport=${transport}`,
      '-e',
      'mail__options__host=host.docker.internal',
      '-e',
      `mail__options__port=${String(mailSink.port)}`,
      '-e',
      'mail__options__secure=false',
      '--add-host',
      'host.docker.internal:host-gateway',
      '-e',
      'BRANCHLEFT_ALLOW_LOCAL_STORAGE=true',
      '-e',
      'storage__images__adapter=ScanningStorageAdapter',
      '-e',
      'storage__images__wraps=LocalImagesStorage',
      '-e',
      'storage__images__quarantinePath=/var/lib/ghost/content/quarantine',
      '-e',
      'storage__images__verdictSource=in-process-fake',
      '-e',
      'storage__media__adapter=ScanningStorageAdapter',
      '-e',
      'storage__media__wraps=LocalMediaStorage',
      '-e',
      'storage__media__quarantinePath=/var/lib/ghost/content/quarantine',
      '-e',
      'storage__media__verdictSource=in-process-fake',
      '-e',
      // The import carries an mp4, an mp3 and a PDF, which only the professional
      // tier stores (image-kind.md, tier-policy.md).
      'storage__media__tier=professional',
      '-e',
      'storage__files__adapter=ScanningStorageAdapter',
      '-e',
      'storage__files__wraps=LocalFilesStorage',
      '-e',
      'storage__files__tier=professional',
      '-e',
      'storage__files__quarantinePath=/var/lib/ghost/content/quarantine',
      '-e',
      'storage__files__verdictSource=in-process-fake',
      ...extraEnv.flatMap((pair) => ['-e', pair]),
      ...(ownFront
        ? [
            // A name in the network's own DNS: Ghost's HTTP client does not read the hosts file.
            ...['--network-alias', new URL(SITE_URL).host],
            ...['-e', 'NODE_EXTRA_CA_CERTS=/tmp/front.crt'],
          ]
        : []),
      process.env.IMAGE ?? 'ghost-platform:ci'
    );
    names.push(name);
    if (front !== undefined) {
      docker('cp', front.key, `${name}:/tmp/front.key`);
      docker('cp', front.crt, `${name}:/tmp/front.crt`);
    }
  };
  const start = async (name: string, closed: boolean): Promise<GhostContainer> => {
    docker('start', name);
    if (closed) docker('exec', '-u', 'root', name, 'touch', '/tmp/front.closed');
    if (ownFront) docker('exec', '-d', '-u', 'root', name, 'node', '-e', FRONT);
    const container = new GhostContainer(name, port);
    const booted = await container.waitForHome();
    assert.ok(booted.ok, `Ghost did not boot: ${booted.detail}`);
    return container;
  };
  const name = `site-import-ghost-${id}`;
  create(name, mail);
  const container = await start(name, false);
  const releaseMail = async () => {
    const released = `${name}-released`;
    docker('stop', name);
    create(released, 'SMTP', '--volumes-from', name);
    const next = await start(released, true);
    return {
      container: next,
      open: () => void docker('exec', '-u', 'root', released, 'rm', '/tmp/front.closed'),
    };
  };
  const admin = new GhostAdmin(container);
  const site: Site = { container, mysql: mysqlName, dbRoot, admin, releaseMail };
  await admin.setupOwner({ email: OWNER_EMAIL, password: PASSWORD, siteTitle: 'SITE_IMPORT_TEST' });
  // A set-up site as the owner step leaves it: the seeded post is removed, the owner has not signed in.
  ghostQuery(
    site,
    "k('posts_authors').whereIn('post_id', k('posts').select('id').where({ slug: 'coming-soon' })).del()"
  );
  ghostQuery(
    site,
    "k('posts_tags').whereIn('post_id', k('posts').select('id').where({ slug: 'coming-soon' })).del()"
  );
  ghostQuery(site, "k('posts').where({ slug: 'coming-soon' }).del()");
  ghostQuery(
    site,
    "k('users').whereIn('id', k('roles_users as ru').join('roles as r', 'r.id', 'ru.role_id').where({ 'r.name': 'Owner' }).select('ru.user_id')).update({ last_seen: null })"
  );
  return site;
}

/** `docker cp` leaves the file owned by the caller; in production the bundle is written by the runner's own user. */
function ownByGhostUser(site: Site, path: string): void {
  const out = spawnSync(
    'docker',
    ['exec', '--user', 'root', site.container.name, 'chown', 'node:node', path],
    { encoding: 'utf8' }
  );
  assert.equal(out.status, 0, 'the bundle belongs to the runner user');
}

function bundleInSite(
  site: Site,
  tarName: string,
  badMember = false,
  scheduledDue?: string
): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-import-'));
  const local = join(dir, 'bundle.tar');
  writeFileSync(local, bundle(badMember, scheduledDue));
  const target = `/tmp/${tarName}`;
  const copied = spawnSync('docker', ['cp', local, `${site.container.name}:${target}`], {
    encoding: 'utf8',
  });
  assert.equal(copied.status, 0, 'the bundle is copied into the site');
  ownByGhostUser(site, target);
  return target;
}

describe('the promotion import runner, in a real Ghost on MySQL', { timeout: 900_000 }, () => {
  after(() => {
    for (const name of names.reverse()) {
      spawnSync('docker', ['rm', '-f', '-v', name], { encoding: 'utf8' });
    }
    for (const name of names) {
      spawnSync('docker', ['network', 'rm', name], { encoding: 'utf8' });
    }
  });

  it('imports a bundle whole, prints counts and the upload map only, and refuses a second run', async () => {
    const site = await startSite('whole');
    const tar = bundleInSite(site, 'bundle.tar');

    const first = runRunner(site, tar);
    assert.equal(first.status, 0, `runner failed: ${first.stderr}`);
    const report = JSON.parse(first.stdout) as {
      counts: Record<string, number>;
      uploads: Record<string, string>;
      members: { leftOut: number };
    };
    // The reader is left out on purpose: the member count is the bundle's two, less one, and it is counted.
    assert.deepEqual(report.counts, { posts: 2, pages: 2, members: 1 });
    assert.equal(report.members.leftOut, 1);
    assert.ok(report.uploads['images/2026/11/hero.png']?.startsWith(`${SITE_URL}/content/images/`));

    assert.equal(
      ghostQuery(
        site,
        "k('posts').where({ type: 'post' }).count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '2'
    );
    assert.equal(
      ghostQuery(site, "k('members').count({ n: '*' }).then((r) => Number(r[0].n))"),
      '1'
    );
    assert.equal(
      ghostQuery(
        site,
        `k('members').where({ email: '${READER}' }).count({ n: '*' }).then((r) => Number(r[0].n))`
      ),
      '0'
    );
    // Only the provisioned staff: the demo's Owner, its extra staff and its support identity are absent.
    assert.equal(
      ghostQuery(
        site,
        "k('users').whereNot({ slug: 'ghost-internal' }).select('email').then((r) => r.map((x) => x.email).join(','))"
      ),
      OWNER_EMAIL
    );
    // Every post keeps an author, and every author is the tenant's owner.
    assert.equal(
      ghostQuery(
        site,
        "k('posts as p').leftJoin('posts_authors as pa', 'pa.post_id', 'p.id').whereNull('pa.id').count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '0',
      'every post has an author'
    );
    assert.equal(
      ghostQuery(
        site,
        `k('posts_authors as pa').join('users as u', 'u.id', 'pa.author_id').whereNot({ 'u.email': '${OWNER_EMAIL}' }).count({ n: '*' }).then((r) => Number(r[0].n))`
      ),
      '0',
      'every author is the owner'
    );
    assert.equal(
      ghostQuery(
        site,
        "k('posts_tags as pt').join('tags as t', 't.id', 'pt.tag_id').where({ 't.slug': 'local' }).count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '1'
    );

    const secret = ghostQuery(
      site,
      "k('api_keys as ak').join('integrations as i', 'i.id', 'ak.integration_id').where({ 'i.slug': 'self-serve-migration' }).select('ak.secret').then((r) => r[0]?.secret ?? '')"
    );
    assert.ok(secret.length > 0, 'the site holds its migration key');
    assert.ok(
      !`${first.stdout}\n${first.stderr}`.includes(secret),
      'the migration key is not printed'
    );

    // Ghost's own "your import has finished" notice goes to the site's owner through the site's mail
    // transport, whatever the runner does; nobody else is mailed. A promotion site's mail is off until the import has passed.
    assert.deepEqual(
      mailSink.recipients.filter((line) => !line.includes(OWNER_EMAIL)),
      [],
      'the import mailed nobody but the owner'
    );
    console.log(`MAIL_RESULT owner notices=${String(mailSink.recipients.length)}`);
    const second = runRunner(site, bundleInSite(site, 'bundle-second.tar'));
    assert.notEqual(second.status, 0, 'a second run is refused');
    assert.match(second.stderr, /site import refused at fresh-site/);
    assert.equal(
      ghostQuery(
        site,
        "k('posts').where({ type: 'post' }).count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '2',
      'the second run wrote nothing'
    );
  });

  it('a scheduled newsletter due during a move is sent to nobody until its mail is released, then once', async () => {
    // Two sites in the same image, each with its own bulk sink: MOVED starts with its mail held and
    // is imported with the runner; CONTROL is an open site made the normal way. Both have the same
    // newsletter due at DUE.
    // Ghost's scheduler publishes by calling the site's own address, so both sites can reach
    // theirs: with an address nobody answers, no site ever sends and the silence means nothing.
    const movedSink = await startBulkSink();
    const controlSink = await startBulkSink();
    try {
      const bulkEnv = (sink: { port: number }) => [
        `bulkEmail__mailgun__baseUrl=http://host.docker.internal:${String(sink.port)}`,
        'bulkEmail__mailgun__domain=sink.example.test',
        'bulkEmail__mailgun__apiKey=sink-key',
      ];
      const moved = await startSite('scheduled-moved', undefined, bulkEnv(movedSink), {
        ownFront: true,
        mail: 'stub',
      });
      const control = await startSite('scheduled-control', undefined, bulkEnv(controlSink), {
        ownFront: true,
      });

      for (const site of [moved, control]) {
        const reach = spawnSync(
          'docker',
          [
            ...['exec', site.container.name, 'node', '-e'],
            `fetch('${SITE_URL}/').then((r) => console.log(r.status), (e) => console.log(String(e.cause ?? e)))`,
          ],
          { encoding: 'utf8' }
        );
        assert.equal(reach.stdout.trim(), '200', 'the site reaches itself at its own address');
      }

      // Due 60 s from now: the import must finish before it, or the test says so.
      const due = new Date(Date.now() + 60_000).toISOString();
      const tar = bundleInSite(moved, 'bundle-scheduled.tar', false, due);
      const run = runRunner(moved, tar);
      assert.equal(run.status, 0, `runner failed: ${run.stderr}`);
      assert.ok(Date.now() < Date.parse(due), 'the import finished before the newsletter was due');

      // CONTROL: the same newsletter, made the normal way on an open site, due at the same moment.
      const { newsletters } = (await control.admin.json('/newsletters/')) as {
        newsletters: { id: string; slug: string }[];
      };
      const newsletter = newsletters[0]!;
      for (const email of ['reader-one@example.test', 'reader-two@example.test']) {
        await control.admin.createMember({
          email,
          name: email,
          newsletters: [{ id: newsletter.id }],
        });
      }
      await control.admin.createPost({
        title: 'Control Story',
        slug: 'control-story',
        html: '<p>control</p>',
        status: 'draft',
      });
      // Ghost takes a post's newsletter only here, on the change from draft to scheduled.
      const { posts } = (await control.admin.json('/posts/slug/control-story/')) as {
        posts: { id: string; updated_at: string }[];
      };
      const draft = posts[0]!;
      const scheduled = await control.admin.call(
        'PUT',
        `/posts/${draft.id}/?newsletter=${newsletter.slug}&email_segment=all`,
        { posts: [{ status: 'scheduled', published_at: due, updated_at: draft.updated_at }] }
      );
      assert.equal(scheduled.status, 200, `the control's post is scheduled: ${scheduled.text}`);

      // Both posts would send: each names a newsletter of its own site that has readers.
      const readersOf = (site: Site, slug: string) =>
        ghostQuery(
          site,
          `k('posts as p').join('members_newsletters as mn', 'mn.newsletter_id', 'p.newsletter_id').where({ 'p.slug': '${slug}' }).count({ n: '*' }).then((r) => Number(r[0].n))`
        );
      assert.equal(
        readersOf(control, 'control-story'),
        '2',
        "the control's newsletter has two readers"
      );
      assert.notEqual(
        readersOf(moved, 'second-story'),
        '0',
        "the moved post's newsletter has readers"
      );

      // Wait until the control has sent, or 45 s after due. Both sites run side by side.
      const deadline = Date.parse(due) + 45_000;
      const statusOf = (site: Site, slug: string) =>
        ghostQuery(
          site,
          `k('posts').where({ slug: '${slug}' }).select('status').then((r) => r[0]?.status ?? '')`
        );
      const messages = (sink: { requests: string[] }) =>
        sink.requests.filter((r) => r.includes('/messages'));
      while (messages(controlSink).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      // Time for a second send, and for a moved site that is slower than the control.
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const controlStatus = statusOf(control, 'control-story');
      const movedStatus = statusOf(moved, 'second-story');
      console.log(
        `BULK_RESULT control=${String(messages(controlSink).length)} (${controlStatus}) ` +
          `moved=${String(messages(movedSink).length)} (${movedStatus})`
      );

      // The control is checked first: if it does not send, the scheduler or the sink does not work,
      // and nothing about the move can be read from the moved site.
      const controlSends = messages(controlSink);
      assert.ok(
        ['sent', 'published'].includes(controlStatus) && controlSends.length === 1,
        `the control did not send exactly once (status "${controlStatus}", ${String(controlSends.length)} requests): ` +
          `the scheduler or the sink does not work, so the move is not read. Its log:\n${control.container.logs()}`
      );

      // The moved site, at the same moment: still scheduled, and no request to its sink.
      assert.equal(
        movedStatus,
        'scheduled',
        'the moved post is still scheduled after its due time'
      );
      assert.deepEqual(
        messages(movedSink),
        [],
        'no newsletter was sent by the moved site before it is published'
      );

      // Mail is released, and the address opens a little later: nothing goes out in between, and the
      // overdue newsletter goes out once.
      const released = await moved.releaseMail();
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      assert.deepEqual(messages(movedSink), [], 'nothing is sent while the address is closed');
      released.open();
      const lastTry = Date.now() + 45_000;
      while (messages(movedSink).length === 0 && Date.now() < lastTry) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const afterwards = statusOf({ ...moved, container: released.container }, 'second-story');
      console.log(`RELEASE_RESULT moved=${String(messages(movedSink).length)} (${afterwards})`);
      assert.ok(
        afterwards === 'published' && messages(movedSink).length === 1,
        `the moved site sends its newsletter once after the release. Its log:\n${released.container.logs()}`
      );
    } finally {
      movedSink.close();
      controlSink.close();
    }
  });

  it('keeps the reader as a member when the recorded approval says it stays', async () => {
    const site = await startSite('stays');
    const tar = bundleInSite(site, 'bundle-stays.tar');
    const run = runRunner(site, tar, [], true);
    assert.equal(run.status, 0, `runner failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout) as {
      counts: Record<string, number>;
      members: { leftOut: number };
    };
    assert.deepEqual(report.counts, { posts: 2, pages: 2, members: 2 });
    assert.equal(report.members.leftOut, 0);
  });

  it('a run that fails between content and members leaves the posts once, and a retry is refused', async () => {
    const site = await startSite('crash');
    const tar = bundleInSite(site, 'bundle-bad.tar', true);

    const failed = runRunner(site, tar, ['--settle-seconds', '30']);
    assert.notEqual(failed.status, 0, 'the run that cannot import its members fails');
    assert.match(failed.stderr, /site import refused at (import-members|counts)/);
    assert.equal(
      ghostQuery(
        site,
        "k('posts').where({ type: 'post' }).count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '2',
      'the posts arrived once'
    );
    assert.equal(
      spawnSync('docker', ['exec', site.container.name, 'test', '-f', MARKER], { encoding: 'utf8' })
        .status,
      0,
      'the start marker was written before the import'
    );

    const retry = runRunner(site, bundleInSite(site, 'bundle-retry.tar', true));
    assert.notEqual(retry.status, 0, 'a retry is refused');
    assert.match(retry.stderr, /site import refused at fresh-site/);
    assert.equal(
      ghostQuery(
        site,
        "k('posts').where({ type: 'post' }).count({ n: '*' }).then((r) => Number(r[0].n))"
      ),
      '2',
      'the retry imported nothing'
    );
  });
  it('import, reset, import again leaves the same content once, and the reset refuses what it must', async () => {
    const site = await startSite('reset');
    const filesOnDisk = () =>
      spawnSync('docker', ['exec', site.container.name, 'sh', '-c', FILES_ON_DISK.slice(1, -1)], {
        encoding: 'utf8',
      }).stdout.trim();
    const state = () =>
      [
        count(site, 'posts', "{ type: 'post' }"),
        count(site, 'posts', "{ type: 'page' }"),
        count(site, 'members'),
        count(site, 'tags'),
        count(site, 'newsletters'),
        filesOnDisk(),
      ].join(',');
    const fresh = state();

    const run1 = runRunner(site, bundleInSite(site, 'bundle-1.tar'), identityArgs());
    assert.equal(run1.status, 0, `the first import ran: ${run1.stderr}`);
    const imported = state();
    assert.notEqual(imported, fresh, 'the import wrote content');

    // Refused by name, and nothing changes.
    const refuse = (promotion: string, reason: string): void => {
      const out = runReset(site, promotion);
      assert.equal(out.status, 2);
      assert.equal(out.stderr.trim(), `refused: ${reason}`);
      assert.equal(state(), imported, `${reason}: nothing changed`);
    };
    refuse('another-request', 'other-request');
    const ownerUsers =
      "k('users').whereIn('id', k('roles_users as ru').join('roles as r', 'r.id', 'ru.role_id').where({ 'r.name': 'Owner' }).select('ru.user_id'))";
    ghostQuery(site, `${ownerUsers}.update({ last_seen: new Date() }).then(() => 'ok')`);
    refuse(PROMOTION, 'site-published');
    ghostQuery(site, `${ownerUsers}.update({ last_seen: null }).then(() => 'ok')`);

    const newestBeforeReset = runState(site).newest;
    const reset = runReset(site, PROMOTION);
    assert.equal(reset.status, 0, `the reset ran: ${reset.stderr}`);
    const newestAfterReset = runState(site).newest;
    assert.ok(
      newestAfterReset === null ||
        (newestBeforeReset !== null &&
          Date.parse(newestAfterReset) <= Date.parse(newestBeforeReset)),
      `the reset does not move the newest change forward (${String(newestBeforeReset)} then ${String(newestAfterReset)})`
    );
    assert.equal(state(), fresh, 'the site is as it was before the import');
    assert.notEqual(
      spawnSync('docker', ['exec', site.container.name, 'test', '-f', MARKER]).status,
      0,
      'the marker is gone'
    );
    assert.equal(runReset(site, PROMOTION).stderr.trim(), 'refused: no-earlier-import');

    const run2 = runRunner(site, bundleInSite(site, 'bundle-2.tar'), identityArgs());
    assert.equal(run2.status, 0, `the second import ran: ${run2.stderr}`);
    assert.equal(state(), imported, 'the same content, once');
    assert.deepEqual(
      JSON.parse(run2.stdout).counts,
      JSON.parse(run1.stdout).counts,
      'the same counts'
    );
  });

  it('the site state equals the import record, differs after a use, and survives Ghost restarting', async () => {
    const site = await startSite('state');
    const run = runRunner(site, bundleInSite(site, 'bundle-state.tar'), identityArgs());
    assert.equal(run.status, 0, `the import ran: ${run.stderr}`);
    const record = (JSON.parse(run.stdout) as { counts: Record<string, number> }).counts;
    const passedAt = Date.parse(
      spawnSync('docker', ['exec', site.container.name, 'date', '-u', '+%Y-%m-%dT%H:%M:%SZ'], {
        encoding: 'utf8',
      }).stdout.trim()
    );
    const unchanged = (when: string): void => {
      const seen = runState(site);
      assert.deepEqual(seen.counts, record, `${when}: the counts are the record's`);
      assert.ok(
        seen.newest === null || Date.parse(seen.newest) <= passedAt,
        `${when}: no change is newer than the pass (${String(seen.newest)})`
      );
    };
    unchanged('right after the import');

    // Ghost's own start and restart, with nobody touching the site.
    spawnSync('docker', ['restart', site.container.name], { encoding: 'utf8' });
    const back = await site.container.waitForHome();
    assert.ok(back.ok, 'Ghost came back');
    unchanged('after Ghost restarted');

    // One edited post.
    ghostQuery(
      site,
      "k('posts').where({ slug: 'second-story' }).update({ updated_at: new Date() }).then(() => 'ok')"
    );
    const edited = runState(site);
    assert.ok(Date.parse(edited.newest ?? '') > passedAt, 'an edited post is newer than the pass');
    ghostQuery(
      site,
      "k('posts').where({ slug: 'second-story' }).update({ updated_at: new Date('2026-11-01T00:00:00Z') }).then(() => 'ok')"
    );
    unchanged('with the post put back');

    // One changed setting.
    ghostQuery(
      site,
      "k('settings').where({ key: 'description' }).update({ value: 'changed', updated_at: new Date() }).then(() => 'ok')"
    );
    assert.ok(Date.parse(runState(site).newest ?? '') > passedAt, 'a changed setting is newer');

    // One new member.
    ghostQuery(
      site,
      "k('members').insert({ id: '5ab000000000000000000001', uuid: '11111111-1111-4111-8111-111111111111', transient_id: '5ab000000000000000000002', email: 'late@example.test', status: 'free', email_disabled: 0, created_at: new Date(), updated_at: new Date() }).then(() => 'ok')"
    );
    assert.equal(
      runState(site).counts.members,
      (record.members ?? 0) + 1,
      'a new member is counted'
    );
  });
  it('no copy of the bundle is left behind by a stop, a kill, a broken transfer or the next call', async () => {
    const site = await startSite('spool');
    const partial = bundle().subarray(0, 4096);
    const leftovers = (): number =>
      Number(
        spawnSync(
          'docker',
          [
            'exec',
            site.container.name,
            'sh',
            '-c',
            "find /tmp -type f \\( -name 'site-import-*.tar' -o -path '*/site-import-spool/*' \\) | wc -l",
          ],
          { encoding: 'utf8' }
        ).stdout.trim()
      );
    /** The runner reading the bundle from standard input, as the host runs it, stopped part way through. */
    const startCopy = async () => {
      const child = spawn('docker', [
        'exec',
        '-i',
        '-e',
        'BRANCHLEFT_READER_STAYS=false',
        site.container.name,
        'node',
        RUNNER,
        '--site-url',
        SITE_URL,
        '--media-base',
        `${SITE_URL}/content`,
        '--demo-address',
        DEMO,
        '--bundle',
        '/dev/stdin',
        '--marker',
        MARKER,
        '--reader',
        READER,
        '--provisioned-staff',
        OWNER_EMAIL,
      ]);
      child.stderr.resume();
      child.stdout.resume();
      const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
      child.stdin.write(partial);
      const deadline = Date.now() + 60_000;
      while (leftovers() === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(leftovers() > 0, 'the copy had begun');
      return { child, closed };
    };
    const signalRunner = (signal: string): void => {
      const out = spawnSync(
        'docker',
        [
          'exec',
          site.container.name,
          'sh',
          '-c',
          `kill -${signal} $(ps -eo pid,args | grep "[s]ite-import.cjs --site-url" | awk '{print $1}')`,
        ],
        { encoding: 'utf8' }
      );
      assert.equal(out.status, 0, 'the runner was signalled');
    };

    // A stop told while the copy is being made.
    const stopped = await startCopy();
    signalRunner('TERM');
    await stopped.closed;
    assert.equal(leftovers(), 0, 'a stop leaves no copy');

    // A broken transfer: the host's side goes away part way.
    const broken = await startCopy();
    broken.child.stdin.end();
    await broken.closed;
    assert.equal(leftovers(), 0, 'a broken transfer leaves no copy');

    // A kill that cannot be caught: the next call of any verb removes it first.
    const killed = await startCopy();
    signalRunner('KILL');
    await killed.closed;
    assert.ok(leftovers() > 0, 'a kill -9 leaves the copy, as nothing could stop it');
    runState(site);
    assert.equal(leftovers(), 0, 'the next call of any verb removes it');
  });

  it('the site state notices every use of the site', async () => {
    const site = await startSite('uses');
    const run = runRunner(site, bundleInSite(site, 'bundle-uses.tar'), identityArgs());
    assert.equal(run.status, 0, `the import ran: ${run.stderr}`);
    const inSite = (script: string): void => {
      const out = spawnSync('docker', ['exec', site.container.name, 'sh', '-c', script], {
        encoding: 'utf8',
      });
      assert.equal(out.status, 0, `${script}: ${out.stderr}`);
    };
    const ownerUsers =
      "k('users').whereIn('id', k('roles_users as ru').join('roles as r', 'r.id', 'ru.role_id').where({ 'r.name': 'Owner' }).select('ru.user_id'))";
    const quiet = () =>
      ghostQuery(site, `${ownerUsers}.update({ last_seen: null }).then(() => 'ok')`);
    const newest = (seen: StateReport): number =>
      seen.newest === null ? 0 : Date.parse(seen.newest);
    const firstId = async (path: string, key: string): Promise<string> =>
      ((await site.admin.json(path)) as Record<string, { id: string }[]>)[key]![0]!.id;
    const created = (res: { status: number }): void => {
      assert.ok(
        res.status === 200 || res.status === 201,
        `the call was accepted: ${String(res.status)}`
      );
    };

    /** Each use, with whether it leaves a time behind (the newest must move) or only its content (a hash must). */
    const uses: [string, 'time' | 'content', () => Promise<void> | void][] = [
      [
        'a post',
        'time',
        async () => site.admin.createPost({ title: 'Used', slug: 'used', html: '<p>x</p>' }),
      ],
      [
        'an edit',
        'time',
        async () => {
          const id = await firstId('/posts/?limit=1', 'posts');
          const got = (await site.admin.json(`/posts/${id}/`)) as {
            posts: { updated_at: string }[];
          };
          created(
            await site.admin.call('PUT', `/posts/${id}/`, {
              posts: [{ title: 'Edited', updated_at: got.posts[0]!.updated_at }],
            })
          );
        },
      ],
      [
        'a member',
        'time',
        async () => site.admin.createMember({ email: 'used@example.test', name: 'Used' }),
      ],
      ['a tag', 'time', async () => site.admin.createTag({ name: 'Used', slug: 'used-tag' })],
      [
        'a label',
        'time',
        async () =>
          created(await site.admin.call('POST', '/labels/', { labels: [{ name: 'Used' }] })),
      ],
      [
        'a newsletter',
        'time',
        async () =>
          created(
            await site.admin.call('POST', '/newsletters/', {
              newsletters: [{ name: 'Used newsletter', subscribe_on_signup: false }],
            })
          ),
      ],
      [
        'a tier',
        'time',
        async () =>
          created(
            await site.admin.call('PUT', `/tiers/${await firstId('/tiers/', 'tiers')}/`, {
              tiers: [{ name: 'Renamed tier' }],
            })
          ),
      ],
      [
        'a staff user',
        'time',
        async () =>
          created(
            await site.admin.call('PUT', `/users/${await firstId('/users/me/', 'users')}/`, {
              users: [{ bio: 'edited' }],
            })
          ),
      ],
      [
        'a staff login',
        'time',
        async () => {
          const again = new GhostAdmin(site.container);
          await again.signIn({ email: OWNER_EMAIL, password: PASSWORD });
        },
      ],
      [
        'an invitation',
        'time',
        async () =>
          created(
            await site.admin.call('POST', '/invites/', {
              invites: [
                {
                  email: 'invited@example.test',
                  role_id: await firstId('/roles/?permissions=assign', 'roles'),
                },
              ],
            })
          ),
      ],
      ['a setting', 'time', async () => site.admin.setSettings({ description: 'A used site' })],
      [
        'an uploaded file',
        'time',
        () =>
          inSite(
            'mkdir -p /var/lib/ghost/content/images/used && echo x > /var/lib/ghost/content/images/used/a.png'
          ),
      ],
      [
        'a theme',
        'time',
        () =>
          inSite(
            'mkdir -p /var/lib/ghost/content/themes/used && echo {} > /var/lib/ghost/content/themes/used/package.json'
          ),
      ],
      [
        "a reader's unsubscribe",
        'content',
        async () =>
          created(
            await site.admin.call(
              'PUT',
              `/members/${await firstId('/members/?limit=1', 'members')}/`,
              {
                members: [{ newsletters: [] }],
              }
            )
          ),
      ],
      [
        'a comment',
        'time',
        () => {
          ghostQuery(
            site,
            "k('members').first('id').then((m) => k('posts').first('id').where({ type: 'post' }).then((p) => k('comments').insert({ id: '5ab0000000000000000000c1', post_id: p.id, member_id: m.id, status: 'published', html: '<p>hi</p>', created_at: new Date(), updated_at: new Date() }))).then(() => 'ok')"
          );
        },
      ],
    ];
    quiet();
    for (const [name, kind, use] of uses) {
      await new Promise((r) => setTimeout(r, 1_100));
      quiet();
      const before = runState(site);
      await new Promise((r) => setTimeout(r, 1_100));
      await use();
      quiet();
      const after = runState(site);
      if (kind === 'time') {
        assert.ok(newest(after) > newest(before), `${name} moves the newest change forward`);
      } else {
        const changed = Object.keys(after.hashes).filter(
          (t) => after.hashes[t] !== before.hashes[t]
        );
        assert.ok(changed.length > 0, `${name} changes the hash of a table`);
      }
    }
  });
});

/** Fake media bytes of a stated size: the proof is about the import's memory and time, not about codecs. */
function blob(size: number, fill: number): Buffer {
  return Buffer.alloc(size, fill);
}

const SCALE_MEMBERS = 1200;
const SCALE_SUPPRESSED = 60;
/** The video's size; SCALE_VIDEO_MB sets it, to find the largest bundle the tenant limit proves. */
const SCALE_VIDEO_BYTES = Number(process.env.SCALE_VIDEO_MB ?? '24') * 1024 * 1024;

/**
 * 1,200 members on two newsletters (60 suppressed, on none), a post that refers to a video, an
 * audio file, a PDF and an image. The newsletters and each member's choices are the source's.
 */
function scaleBundle(): { tar: Buffer; expectedWeekly: number; expectedDaily: number } {
  const id = () => crypto.randomBytes(12).toString('hex');
  const at = '2026-11-01T00:00:00.000Z';
  const newsletters = [
    { id: 'src-weekly', slug: 'weekly', name: 'Weekly' },
    { id: 'src-daily', slug: 'daily', name: 'Daily' },
  ];
  const members = Array.from({ length: SCALE_MEMBERS }, (_, i) => {
    const suppressed = i < SCALE_SUPPRESSED;
    const newsletterIds = suppressed
      ? []
      : i % 3 === 0
        ? ['src-weekly', 'src-daily']
        : ['src-weekly'];
    return {
      id: id(),
      email: `scale-${String(i)}@example.test`,
      name: `Scale ${String(i)}`,
      subscribed: !suppressed,
      subscriptions: newsletterIds.map((n) => ({ status: 'active', newsletter: { id: n } })),
    };
  });
  const expectedWeekly = members.filter((m) => m.subscribed).length;
  const expectedDaily = members.filter((m) =>
    m.subscriptions.some((x) => x.newsletter.id === 'src-daily')
  ).length;
  const video = blob(SCALE_VIDEO_BYTES, 0x56);
  const audio = blob(4 * 1024 * 1024, 0x41);
  const pdf = blob(2 * 1024 * 1024, 0x50);
  const image = png();
  const post = {
    id: id(),
    title: 'Media Story',
    slug: 'media-story',
    status: 'published',
    type: 'post',
    visibility: 'public',
    html: null,
    // A real export keeps video, audio and file cards in lexical: Ghost's import drops a bare <video>.
    lexical: JSON.stringify({
      root: {
        type: 'root',
        version: 1,
        format: '',
        indent: 0,
        direction: null,
        children: [
          {
            type: 'video',
            version: 1,
            src: '__GHOST_URL__/content/media/2026/11/clip.mp4',
            caption: '',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            width: 640,
            height: 360,
            duration: 1,
            thumbnailSrc: '',
            customThumbnailSrc: '',
            thumbnailWidth: null,
            thumbnailHeight: null,
            cardWidth: 'regular',
            loop: false,
          },
          {
            type: 'audio',
            version: 1,
            src: '__GHOST_URL__/content/media/2026/11/theme.mp3',
            title: 'Theme',
            duration: 1,
            mimeType: 'audio/mpeg',
            thumbnailSrc: '',
          },
          {
            type: 'file',
            version: 1,
            src: '__GHOST_URL__/content/files/2026/11/report.pdf',
            fileTitle: 'Report',
            fileCaption: '',
            fileName: 'report.pdf',
            fileSize: 2097152,
          },
          {
            type: 'image',
            version: 1,
            src: '__GHOST_URL__/content/images/2026/11/hero.png',
            width: null,
            height: null,
            title: '',
            alt: '',
            caption: '',
            cardWidth: 'regular',
            href: '',
          },
        ],
      },
    }),
    created_at: at,
    updated_at: at,
    published_at: at,
  };
  const content = {
    db: [
      {
        meta: { exported_on: 1, version: '6.0.0' },
        data: { posts: [post], newsletters, posts_tags: [] },
      },
    ],
  };
  const carried = [
    { path: 'content/media/2026/11/clip.mp4', data: video },
    { path: 'content/media/2026/11/theme.mp3', data: audio },
    { path: 'content/files/2026/11/report.pdf', data: pdf },
    { path: 'content/images/2026/11/hero.png', data: image },
  ];
  const listed = carried.map((f) => ({
    path: f.path,
    size: f.data.length,
    sha256: crypto.createHash('sha256').update(f.data).digest('hex'),
    status: 'carried',
  }));
  const csv =
    [
      'id,email,name,note,subscribed_to_emails,complimentary_plan,labels,tiers,created_at',
      ...members.map(
        (m) => `${m.id},${m.email},${m.name},,${m.subscribed ? 'true' : 'false'},,,,${at}`
      ),
    ].join('\n') + '\n';
  const manifest = {
    complete: true,
    extensions: [
      {
        name: 'members_and_subscriptions',
        status: 'complete',
        expected: SCALE_MEMBERS,
        present: SCALE_MEMBERS,
        notes: [],
        info: [],
      },
    ],
    mediaFiles: { files: listed, danglingReferences: [] },
  };
  const tar = tarOf([
    { name: 'content_and_settings.json', data: JSON.stringify(content) },
    { name: 'members.json', data: JSON.stringify({ members }) },
    { name: 'members.csv', data: csv },
    { name: 'post_analytics.csv', data: 'post_id,visits\n' },
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    ...carried.map((f) => ({ name: f.path, data: f.data })),
  ]);
  return { tar, expectedWeekly, expectedDaily };
}

/** The runner, run asynchronously so the caller can sample the container's memory while it runs. */
function runRunnerAsync(
  site: Site,
  bundlePath: string
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('docker', [
      'exec',
      '-e',
      'BRANCHLEFT_READER_STAYS=false',
      site.container.name,
      'node',
      RUNNER,
      '--site-url',
      SITE_URL,
      '--media-base',
      `${SITE_URL}/content`,
      '--demo-address',
      DEMO,
      '--bundle',
      bundlePath,
      '--marker',
      MARKER,
      '--reader',
      READER,
      '--provisioned-staff',
      OWNER_EMAIL,
    ]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** The container's memory in use, in MiB, from docker stats. */
function memoryMiB(name: string): number {
  const out = spawnSync('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', name], {
    encoding: 'utf8',
  });
  const match = /([\d.]+)(MiB|GiB)/.exec(out.stdout);
  if (match === null) return 0;
  const value = Number(match[1]);
  return match[2] === 'GiB' ? value * 1024 : value;
}

describe(
  'the runner at the tenant limit: 1,200 members, newsletters and media, in a 640 MiB container',
  { timeout: 1_800_000 },
  () => {
    after(() => {
      for (const name of [...names].reverse()) {
        spawnSync('docker', ['rm', '-f', '-v', name], { encoding: 'utf8' });
      }
      for (const name of names) {
        spawnSync('docker', ['network', 'rm', name], { encoding: 'utf8' });
      }
    });
    it('carries newsletters, members and media whole, and reports the time and the peak memory', async () => {
      const site = await startSite('scale', '640m');
      const { tar, expectedWeekly, expectedDaily } = scaleBundle();
      const dir = mkdtempSync(join(tmpdir(), 'site-import-scale-'));
      const local = join(dir, 'bundle.tar');
      writeFileSync(local, tar);
      const target = '/tmp/bundle-scale.tar';
      assert.equal(
        spawnSync('docker', ['cp', local, `${site.container.name}:${target}`], { encoding: 'utf8' })
          .status,
        0
      );
      ownByGhostUser(site, target);

      let peak = 0;
      const sampler = setInterval(() => {
        peak = Math.max(peak, memoryMiB(site.container.name));
      }, 1000);
      const started = Date.now();
      const run = await runRunnerAsync(site, target);
      const seconds = (Date.now() - started) / 1000;
      clearInterval(sampler);
      peak = Math.max(peak, memoryMiB(site.container.name));

      assert.equal(run.status, 0, `runner failed: ${run.stderr}`);
      const report = JSON.parse(run.stdout) as {
        counts: Record<string, number>;
        members: Record<string, number>;
        uploads: Record<string, string>;
        missingMedia: { count: number };
      };
      assert.deepEqual(report.members, {
        in: SCALE_MEMBERS,
        out: SCALE_MEMBERS,
        suppressed: SCALE_SUPPRESSED,
        leftOut: 0,
      });
      assert.equal(report.missingMedia.count, 0);
      assert.equal(
        Object.keys(report.uploads).length,
        4,
        'video, audio, file and image are uploaded'
      );
      assert.equal(
        ghostQuery(site, "k('members').count({ n: '*' }).then((r) => Number(r[0].n))"),
        String(SCALE_MEMBERS)
      );
      assert.equal(
        ghostQuery(
          site,
          "k('members_newsletters as mn').join('newsletters as n', 'n.id', 'mn.newsletter_id').where({ 'n.slug': 'weekly' }).count({ n: '*' }).then((r) => Number(r[0].n))"
        ),
        String(expectedWeekly)
      );
      assert.equal(
        ghostQuery(
          site,
          "k('members_newsletters as mn').join('newsletters as n', 'n.id', 'mn.newsletter_id').where({ 'n.slug': 'daily' }).count({ n: '*' }).then((r) => Number(r[0].n))"
        ),
        String(expectedDaily)
      );
      assert.equal(
        ghostQuery(
          site,
          "k('members as m').leftJoin('members_newsletters as mn', 'mn.member_id', 'm.id').whereNull('mn.id').count({ n: '*' }).then((r) => Number(r[0].n))"
        ),
        String(SCALE_SUPPRESSED),
        'the suppressed members are on no newsletter'
      );
      const left = spawnSync('docker', ['exec', site.container.name, 'test', '-f', target], {
        encoding: 'utf8',
      });
      assert.notEqual(left.status, 0, 'no plaintext bundle is left in the container');
      const oom = spawnSync(
        'docker',
        ['inspect', '--format', '{{.State.OOMKilled}}', site.container.name],
        { encoding: 'utf8' }
      );
      assert.equal(oom.stdout.trim(), 'false', 'the container was not killed for memory');
      // The measured figures, for the PR body.
      console.log(
        `SCALE_RESULT seconds=${seconds.toFixed(1)} peakMiB=${peak.toFixed(0)} bundleMiB=${(tar.length / 1048576).toFixed(1)} counts=${JSON.stringify(report.counts)}`
      );
    });
  }
);

/** Every table's newest change time and row count, read through Ghost's own connection inside the site. */
const SNAPSHOT =
  "(async () => { const db = k.client.config.connection.database; const cols = await k('information_schema.COLUMNS').where({ TABLE_SCHEMA: db }).whereIn('COLUMN_NAME', ['created_at', 'updated_at', 'last_seen', 'last_seen_at']).whereIn('DATA_TYPE', ['datetime', 'timestamp']).select('TABLE_NAME', 'COLUMN_NAME'); const out = {}; for (const c of cols) { const r = await k(c.TABLE_NAME).max(c.COLUMN_NAME + ' as t').count({ n: '*' }); out[c.TABLE_NAME + '.' + c.COLUMN_NAME] = [String(r[0].t), Number(r[0].n)]; } return JSON.stringify(out); })()";

/** The tables whose newest time or row count moved between two snapshots. */
function tablesThatMoved(before: string, after: string): string[] {
  const a = JSON.parse(before) as Record<string, unknown>;
  const b = JSON.parse(after) as Record<string, unknown>;
  const moved = new Set<string>();
  for (const key of Object.keys(b)) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) moved.add(key.split('.')[0]!);
  }
  return [...moved].sort();
}

const IDLE_MINUTES = Number(process.env.IDLE_MINUTES ?? '2');

describe(
  'Ghost keeping house, with nobody at the site',
  { timeout: (IDLE_MINUTES + 20) * 60_000 },
  () => {
    it('writes only the tables the site state leaves out, in a start, a restart and an idle spell', async () => {
      const site = await startSite('idle');
      const run = runRunner(site, bundleInSite(site, 'bundle-idle.tar'), identityArgs());
      assert.equal(run.status, 0, `the import ran: ${run.stderr}`);
      const passedAt = Date.parse(
        spawnSync('docker', ['exec', site.container.name, 'date', '-u', '+%Y-%m-%dT%H:%M:%SZ'], {
          encoding: 'utf8',
        }).stdout.trim()
      );
      const atPass = ghostQuery(site, SNAPSHOT);

      spawnSync('docker', ['restart', site.container.name], { encoding: 'utf8' });
      assert.ok((await site.container.waitForHome()).ok, 'Ghost came back');
      const afterRestart = ghostQuery(site, SNAPSHOT);
      console.log(`HOUSEKEEPING restart moved: ${tablesThatMoved(atPass, afterRestart).join(',')}`);

      await new Promise((resolve) => setTimeout(resolve, IDLE_MINUTES * 60_000));
      const afterIdle = ghostQuery(site, SNAPSHOT);
      const moved = tablesThatMoved(atPass, afterIdle);
      console.log(`HOUSEKEEPING after ${String(IDLE_MINUTES)} minutes moved: ${moved.join(',')}`);
      assert.deepEqual(
        moved.filter((table) => !TABLES_GHOST_WRITES_ITSELF.includes(table)),
        [],
        'only tables named as Ghost keeping house moved'
      );
      const seen = runState(site);
      assert.ok(
        seen.newest === null || Date.parse(seen.newest) <= passedAt,
        `the site state did not move: ${String(seen.newest)}`
      );
    });
  }
);
