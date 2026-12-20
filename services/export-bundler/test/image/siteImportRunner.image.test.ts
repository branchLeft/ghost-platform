// Runs the shipped promotion import runner (/opt/branchleft/export-bundler/site-import.cjs, built
// into the image by the Dockerfile) inside a real Ghost container on MySQL, against a bundle that
// carries posts, a page, a tag, an image and members. Proves: the bundle arrives whole, a second
// run is refused, and the output holds no migration key.
//
// Usage: IMAGE=ghost-platform:ci node --test test/image/siteImportRunner.image.test.ts
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { docker, reservePort, runStep } from '../../../../test-support/image-harness.mjs';
import { GhostAdmin } from '../../../../test-support/ghost-admin.mjs';
import { GhostContainer } from '../../../../test-support/ghost-container.mjs';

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
function bundle(badMember = false): Buffer {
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
  // The first and the page have a demo author; the second post has no author row in the export.
  const postsAuthors = [
    { id: id(), post_id: posts[0]!.id, author_id: staff[0], sort_order: 0 },
    { id: id(), post_id: posts[2]!.id, author_id: staff[1], sort_order: 0 },
  ];
  const postTags = [{ post_id: posts[0]!.id, tag_id: tag.id }];
  const content = {
    db: [
      {
        meta: { exported_on: 1, version: '6.0.0' },
        data: {
          posts,
          tags: [tag],
          posts_tags: postTags,
          users,
          roles: [adminRole],
          roles_users: rolesUsers,
          posts_authors: postsAuthors,
        },
      },
    ],
  };
  const members = [
    {
      id: id(),
      email: 'reader-one@example.test',
      name: 'Reader One',
      tiers: [],
      subscriptions: [],
    },
    {
      id: id(),
      email: badMember ? 'not-an-address' : 'reader-two@example.test',
      name: 'Reader Two',
      tiers: [],
      subscriptions: [],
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
      'email,name,subscribed_to_emails,complimentary_plan,tiers',
      ...members.map((m) => `${m.email},${m.name},true,false,`),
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
}

function sqlOn(site: Site, statement: string): string {
  const out = spawnSync(
    'docker',
    [
      'exec',
      site.mysql,
      'mysql',
      '-N',
      '-B',
      '-uroot',
      `-p${site.dbRoot}`,
      'ghost',
      '-e',
      statement,
    ],
    { encoding: 'utf8' }
  );
  if (out.status !== 0) throw new Error(`mysql query failed with status ${String(out.status)}`);
  return out.stdout.trim();
}

/** The runner, run in the site's container. Returns exit status and both streams. */
function runRunner(site: Site, bundlePath: string, readerStays = false) {
  return spawnSync(
    'docker',
    [
      'exec',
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
      '--reader-stays',
      readerStays ? 'true' : 'false',
      '--provisioned-staff',
      OWNER_EMAIL,
    ],
    { encoding: 'utf8' }
  );
}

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

async function startSite(tag: string): Promise<Site> {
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
  const name = `site-import-ghost-${id}`;
  docker(
    'create',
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
    'mail__transport=Direct',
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
    'storage__files__adapter=ScanningStorageAdapter',
    '-e',
    'storage__files__wraps=LocalFilesStorage',
    '-e',
    'storage__files__quarantinePath=/var/lib/ghost/content/quarantine',
    '-e',
    'storage__files__verdictSource=in-process-fake',
    process.env.IMAGE ?? 'ghost-platform:ci'
  );
  names.push(name);
  docker('start', name);
  const container = new GhostContainer(name, port);
  const booted = await container.waitForHome();
  assert.ok(booted.ok, `Ghost did not boot: ${booted.detail}`);
  const site: Site = { container, mysql: mysqlName, dbRoot };
  const admin = new GhostAdmin(container);
  await admin.setupOwner({ email: OWNER_EMAIL, password: PASSWORD, siteTitle: 'SITE_IMPORT_TEST' });
  // A set-up site as the owner step leaves it: the seeded post is removed, the owner has not signed in.
  sqlOn(
    site,
    "DELETE FROM posts_authors WHERE post_id IN (SELECT id FROM posts WHERE slug = 'coming-soon')"
  );
  sqlOn(
    site,
    "DELETE FROM posts_tags WHERE post_id IN (SELECT id FROM posts WHERE slug = 'coming-soon')"
  );
  sqlOn(site, "DELETE FROM posts WHERE slug = 'coming-soon'");
  sqlOn(
    site,
    "UPDATE users SET last_seen = NULL WHERE id IN (SELECT user_id FROM roles_users ru JOIN roles r ON r.id = ru.role_id WHERE r.name = 'Owner')"
  );
  return site;
}

function bundleInSite(site: Site, tarName: string, badMember = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-import-'));
  const local = join(dir, 'bundle.tar');
  writeFileSync(local, bundle(badMember));
  const target = `/tmp/${tarName}`;
  const copied = spawnSync('docker', ['cp', local, `${site.container.name}:${target}`], {
    encoding: 'utf8',
  });
  assert.equal(copied.status, 0, 'the bundle is copied into the site');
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
      leftOut: Record<string, number>;
    };
    // The reader is left out on purpose: the member count is the bundle's two, less one, and it is counted.
    assert.deepEqual(report.counts, { posts: 2, pages: 2, members: 1 });
    assert.deepEqual(report.leftOut, { members: 1 });
    assert.ok(report.uploads['images/2026/11/hero.png']?.startsWith(`${SITE_URL}/content/images/`));

    assert.equal(sqlOn(site, "SELECT COUNT(*) FROM posts WHERE type = 'post'"), '2');
    assert.equal(sqlOn(site, 'SELECT COUNT(*) FROM members'), '1');
    assert.equal(sqlOn(site, `SELECT COUNT(*) FROM members WHERE email = '${READER}'`), '0');
    // Only the provisioned staff: the demo's Owner, its extra staff and its support identity are absent.
    assert.equal(
      sqlOn(
        site,
        "SELECT GROUP_CONCAT(email ORDER BY email) FROM users WHERE slug <> 'ghost-internal'"
      ),
      OWNER_EMAIL
    );
    // Every post keeps an author, and the author is the tenant's owner.
    assert.equal(
      sqlOn(
        site,
        'SELECT COUNT(*) FROM posts p WHERE NOT EXISTS (SELECT 1 FROM posts_authors pa WHERE pa.post_id = p.id)'
      ),
      '0',
      'every post has an author'
    );
    assert.equal(
      sqlOn(
        site,
        "SELECT COUNT(*) FROM posts_authors pa JOIN users u ON u.id = pa.author_id WHERE u.email <> '" +
          OWNER_EMAIL +
          "'"
      ),
      '0',
      'every author is the owner'
    );
    assert.equal(
      sqlOn(
        site,
        "SELECT COUNT(*) FROM posts_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.slug = 'local'"
      ),
      '1'
    );

    const secret = sqlOn(
      site,
      "SELECT k.secret FROM api_keys k JOIN integrations i ON i.id = k.integration_id WHERE i.slug = 'self-serve-migration'"
    );
    assert.ok(secret.length > 0, 'the site holds its migration key');
    assert.ok(
      !`${first.stdout}\n${first.stderr}`.includes(secret),
      'the migration key is not printed'
    );

    const second = runRunner(site, tar);
    assert.notEqual(second.status, 0, 'a second run is refused');
    assert.match(second.stderr, /site import refused at fresh-site/);
    assert.equal(
      sqlOn(site, "SELECT COUNT(*) FROM posts WHERE type = 'post'"),
      '2',
      'the second run wrote nothing'
    );
  });

  it('keeps the reader as a member when the recorded approval says it stays', async () => {
    const site = await startSite('stays');
    const tar = bundleInSite(site, 'bundle-stays.tar');
    const run = runRunner(site, tar, true);
    assert.equal(run.status, 0, `runner failed: ${run.stderr}`);
    const report = JSON.parse(run.stdout) as { counts: Record<string, number>; leftOut: unknown };
    assert.deepEqual(report.counts, { posts: 2, pages: 2, members: 2 });
    assert.deepEqual(report.leftOut, { members: 0 });
    assert.equal(sqlOn(site, `SELECT COUNT(*) FROM members WHERE email = '${READER}'`), '1');
  });

  it('a run that fails between content and members leaves the posts once, and a retry is refused', async () => {
    const site = await startSite('crash');
    const tar = bundleInSite(site, 'bundle-bad.tar', true);

    const failed = runRunner(site, tar);
    assert.notEqual(failed.status, 0, 'the run that cannot import its members fails');
    assert.match(failed.stderr, /site import refused at (import-members|counts)/);
    assert.equal(
      sqlOn(site, "SELECT COUNT(*) FROM posts WHERE type = 'post'"),
      '2',
      'the posts arrived once'
    );
    assert.equal(
      spawnSync('docker', ['exec', site.container.name, 'test', '-f', MARKER], { encoding: 'utf8' })
        .status,
      0,
      'the start marker was written before the import'
    );

    const retry = runRunner(site, tar);
    assert.notEqual(retry.status, 0, 'a retry is refused');
    assert.match(retry.stderr, /site import refused at fresh-site/);
    assert.equal(
      sqlOn(site, "SELECT COUNT(*) FROM posts WHERE type = 'post'"),
      '2',
      'the retry imported nothing'
    );
  });
});
