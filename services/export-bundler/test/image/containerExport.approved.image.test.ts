// The approved export of a demo, end to end: the command line the host's forced command builds
// (shared-infra export_entry.py build_approved_argv, its values copied here as literals), run as the
// real CLI (dist/cli.js) against a real Ghost on MySQL in a container named by this test. The bundle
// is decrypted with the matching key, read back through openBundle, and the host's disk is searched
// for plaintext, also after the CLI is killed half way.
//
// Usage (one Docker-heavy run at a time; this test names only the containers it starts):
//   IMAGE=ghost-platform:5357 AGE_IMAGE=ghost-platform:5357-age \
//   PROGRAM=$PWD/dist/containerExport/program.js CLI=$PWD/dist/cli.js \
//   npx vitest run test/image/containerExport.approved.image.test.ts
// Without the four variables the suite is skipped. `age` is not on this host: a shim on PATH runs the
// test-only image's age.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBundle, readTar } from '../../src/bundleReader.js';

const IMAGE = process.env.IMAGE;
const AGE_IMAGE = process.env.AGE_IMAGE;
const PROGRAM = process.env.PROGRAM;
const CLI = process.env.CLI;
const HARNESS = new URL('../../../../test/test-support/ghost-container.mjs', import.meta.url)
  .pathname;
const ADMIN_HARNESS = new URL('../../../../test/test-support/ghost-admin.mjs', import.meta.url)
  .pathname;
const RUN = randomBytes(4).toString('hex');
const PASSWORD = `Xk9-approved-${RUN}`;
const MYSQL_ROOT = `root-${randomBytes(6).toString('hex')}`;
const DEMO_SLUG = 'demo-1';
const DEMO_ID = `demo-uuid-${RUN}`;
const MARKERS = [
  'CB_POST',
  'CB_PAGE',
  'CB_FREE',
  'CB_UNSUB',
  'CB_NOTE',
  'CB_PUBLISHED',
  'CB_HIDDEN',
  'CB_REPORTED',
  'CB_MEDIA_HERO',
  'CB_GUIDE_BYTES',
];

function sh(cmd: string, args: string[], input?: Buffer): Buffer {
  const run = spawnSync(cmd, args, { input, maxBuffer: 512 << 20 });
  if (run.status !== 0)
    throw new Error(
      `${cmd} ${args[0]} failed (${run.status}): ${run.stderr.toString().slice(0, 300)}`
    );
  return run.stdout;
}
const docker = (...args: string[]) => sh('docker', args).toString('utf8');

function hex(run: string, n: number): string {
  return (run.padEnd(16, '0') + String(n).padStart(8, '0')).slice(0, 24);
}

function body(res: { status: number; text: string }, route: string): any {
  if (res.status >= 300)
    throw new Error(`${route} answered ${res.status}: ${res.text.slice(0, 900)}`);
  return JSON.parse(res.text);
}

/** Every file under a directory, as paths. */
function filesUnder(dir: string): string[] {
  // A directory the run never made holds nothing.
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

/** The first plaintext marker found in any file under the directories, or undefined. */
function plaintextIn(dirs: string[]): string | undefined {
  for (const dir of dirs) {
    for (const file of filesUnder(dir)) {
      const bytes = readFileSync(file);
      const hit = MARKERS.find((m) => bytes.includes(Buffer.from(m)));
      if (hit !== undefined) return `${hit} in ${file}`;
    }
  }
  return undefined;
}

describe.skipIf(!IMAGE || !AGE_IMAGE || !PROGRAM || !CLI)(
  'an approved demo export, through the CLI, opened by openBundle',
  () => {
    let work = '';
    let shimDir = '';
    let mysqlName = '';
    let ghostName = '';
    let renamed = '';
    let recipient = '';
    let keyDir = '';

    beforeAll(async () => {
      work = mkdtempSync(join(tmpdir(), `approved-${RUN}-`));
      keyDir = join(work, 'age');
      mkdirSync(keyDir, { recursive: true });
      // The `age` the CLI calls: the test-only image's, run through docker with stdin passed on.
      shimDir = join(work, 'bin');
      mkdirSync(shimDir, { recursive: true });
      writeFileSync(
        join(shimDir, 'age'),
        `#!/bin/sh\nexec docker run --rm -i ${AGE_IMAGE} age "$@"\n`
      );
      chmodSync(join(shimDir, 'age'), 0o755);

      sh('docker', [
        'run',
        '--rm',
        '-v',
        `${keyDir}:/w`,
        AGE_IMAGE as string,
        'age-keygen',
        '-o',
        '/w/key.txt',
      ]);
      recipient =
        readFileSync(join(keyDir, 'key.txt'), 'utf8').match(/public key: (age1\S+)/)?.[1] ?? '';
      expect(recipient).toMatch(/^age1/);

      mysqlName = `cb-mysql-${RUN}`;
      docker(
        'run',
        '-d',
        '--name',
        mysqlName,
        '-e',
        `MYSQL_ROOT_PASSWORD=${MYSQL_ROOT}`,
        '-e',
        'MYSQL_DATABASE=ghost',
        'mysql:8.0'
      );
      for (let i = 0; i < 90; i += 1) {
        const ping = spawnSync(
          'docker',
          ['exec', mysqlName, 'mysqladmin', 'ping', '-h', '127.0.0.1', '-uroot', `-p${MYSQL_ROOT}`],
          { encoding: 'utf8' }
        );
        if (ping.status === 0) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      const ip = docker(
        'inspect',
        '-f',
        '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
        mysqlName
      ).trim();
      const harness = (await import(HARNESS)) as {
        GhostContainer: {
          start: (e: Record<string, string>) => Promise<{ name: string; remove: () => void }>;
        };
      };
      const adminHarness = (await import(ADMIN_HARNESS)) as { GhostAdmin: new (c: unknown) => any };
      const ghost = await harness.GhostContainer.start({
        BRANCHLEFT_DEMO_SLUG: DEMO_SLUG,
        BRANCHLEFT_DEMO_ID: DEMO_ID,
        database__client: 'mysql2',
        database__connection__host: ip,
        database__connection__user: 'root',
        database__connection__password: MYSQL_ROOT,
        database__connection__database: 'ghost',
      });
      ghostName = ghost.name;
      const admin = new adminHarness.GhostAdmin(ghost);
      await admin.setupOwner({
        email: `owner-${RUN}@example.test`,
        password: PASSWORD,
        siteTitle: 'CB_SITE',
      });

      // Media of each kind: an image (the feature image), a file, a video and an audio file, all referenced.
      const files: [string, string][] = [
        ['images/2026/12/hero.png', 'CB_MEDIA_HERO'],
        ['files/2026/12/guide.pdf', 'CB_GUIDE_BYTES'],
        ['media/2026/12/clip.mp4', 'CB_CLIP_BYTES'],
        ['media/2026/12/voice.mp3', 'CB_VOICE_BYTES'],
        ['images/2026/12/unused.png', 'CB_UNUSED'],
      ];
      for (const [rel, text] of files) {
        const local = join(work, rel.replace(/\//g, '_'));
        writeFileSync(local, text);
        docker(
          'exec',
          ghostName,
          'mkdir',
          '-p',
          `/var/lib/ghost/content/${rel.split('/').slice(0, -1).join('/')}`
        );
        docker('cp', local, `${ghostName}:/var/lib/ghost/content/${rel}`);
      }
      docker(
        'exec',
        '--user',
        'root',
        ghostName,
        'chown',
        '-R',
        'node:node',
        '/var/lib/ghost/content'
      );

      // Two newsletters: the demo carries both, each member's choices set by id.
      const newsletters = body(await admin.call('GET', '/newsletters/'), 'list newsletters')
        .newsletters as { id: string }[];
      const second = body(
        await admin.call('POST', '/newsletters/', { newsletters: [{ name: 'CB_NEWS2' }] }),
        'create second newsletter'
      ).newsletters[0] as { id: string };
      const [first] = newsletters;
      body(
        await admin.call('POST', '/tags/', { tags: [{ slug: 'cb-tag', name: 'CB_TAG' }] }),
        'create tag'
      );
      const tier = body(
        await admin.call('POST', '/tiers/', {
          tiers: [{ name: 'CB_TIER', currency: 'gbp', monthly_price: 500, yearly_price: 5000 }],
        }),
        'create tier'
      );
      const tierId: string = tier.tiers[0].id;
      body(
        await admin.call('POST', '/posts/?source=html', {
          posts: [
            {
              slug: 'cb-post',
              title: 'CB_POST',
              status: 'published',
              html: `<p>CB_BODY</p><a href="__GHOST_URL__/content/files/2026/12/guide.pdf">guide</a><a href="__GHOST_URL__/content/media/2026/12/clip.mp4">clip</a><a href="__GHOST_URL__/content/media/2026/12/voice.mp3">voice</a>`,
              feature_image: '__GHOST_URL__/content/images/2026/12/hero.png',
              tags: [{ slug: 'cb-tag' }],
            },
          ],
        }),
        'create post'
      );
      body(
        await admin.call('POST', '/pages/?source=html', {
          pages: [
            { slug: 'cb-page', title: 'CB_PAGE', status: 'published', html: '<p>CB_PAGE_BODY</p>' },
          ],
        }),
        'create page'
      );
      // Free: on both newsletters. Unsubscribed: on none. Suppressed (set below): on none. Paid: a tier.
      const members = [
        {
          email: `cb-free-${RUN}@example.test`,
          name: 'CB_FREE',
          note: 'CB_NOTE',
          newsletters: [{ id: first!.id }, { id: second.id }],
          labels: [{ name: 'cb-label' }],
        },
        { email: `cb-unsub-${RUN}@example.test`, name: 'CB_UNSUB', newsletters: [] },
        { email: `cb-supp-${RUN}@example.test`, name: 'CB_SUPP', newsletters: [] },
        { email: `cb-paid-${RUN}@example.test`, name: 'CB_PAID', newsletters: [{ id: first!.id }] },
      ];
      for (const member of members)
        body(await admin.call('POST', '/members/', { members: [member] }), 'create member');
      const listed = body(await admin.call('GET', '/members/?limit=all'), 'list members')
        .members as { id: string; email: string }[];
      const idOf = (prefix: string) => listed.find((m) => m.email.startsWith(prefix))!.id;
      const freeId = idOf(`cb-free-${RUN}`);
      const paidId = idOf(`cb-paid-${RUN}`);
      const suppId = idOf(`cb-supp-${RUN}`);
      const postId = body(await admin.call('GET', '/posts/?filter=slug:cb-post'), 'find post')
        .posts[0].id;
      // Rows are written through Ghost's own database connection inside the container, never raw SQL.
      const db = (js: string) =>
        docker(
          'exec',
          ghostName,
          'node',
          '-e',
          `const r=require('module').createRequire('/var/lib/ghost/current/package.json');const k=r('/var/lib/ghost/current/core/server/data/db/connection.js');(async()=>{${js};await k.destroy()})().catch(e=>{console.error(e.message);process.exit(1)})`
        );
      db(`await k('members').where('id', ${JSON.stringify(suppId)}).update({ email_disabled: 1 })`);
      db(
        `await k('members_products').insert({ id: ${JSON.stringify(hex(RUN, 1))}, member_id: ${JSON.stringify(paidId)}, product_id: ${JSON.stringify(tierId)} })`
      );
      // Three comments count (published, hidden, a published one reported); the deleted one does not.
      db(
        `await k('comments').insert([` +
          `{ id: ${JSON.stringify(hex(RUN, 2))}, post_id: ${JSON.stringify(postId)}, member_id: ${JSON.stringify(freeId)}, status: 'published', html: '<p>CB_PUBLISHED</p>', created_at: k.fn.now(), updated_at: k.fn.now() },` +
          `{ id: ${JSON.stringify(hex(RUN, 3))}, post_id: ${JSON.stringify(postId)}, member_id: ${JSON.stringify(freeId)}, status: 'hidden', html: '<p>CB_HIDDEN</p>', created_at: k.fn.now(), updated_at: k.fn.now() },` +
          `{ id: ${JSON.stringify(hex(RUN, 4))}, post_id: ${JSON.stringify(postId)}, member_id: ${JSON.stringify(freeId)}, status: 'deleted', html: '<p>CB_DELETED</p>', created_at: k.fn.now(), updated_at: k.fn.now() },` +
          `{ id: ${JSON.stringify(hex(RUN, 5))}, post_id: ${JSON.stringify(postId)}, member_id: ${JSON.stringify(paidId)}, status: 'published', html: '<p>CB_REPORTED</p>', created_at: k.fn.now(), updated_at: k.fn.now() }` +
          `])`
      );
      db(
        `await k('comment_reports').insert({ id: ${JSON.stringify(hex(RUN, 6))}, comment_id: ${JSON.stringify(hex(RUN, 5))}, member_id: ${JSON.stringify(freeId)}, created_at: k.fn.now(), updated_at: k.fn.now() })`
      );

      // Renamed last: the harness's own helpers address the container by its first name.
      renamed = `cb-${DEMO_SLUG}-${RUN}`;
      docker('rename', ghostName, renamed);
    }, 900_000);

    afterAll(() => {
      for (const name of [renamed, ghostName, mysqlName].filter((n) => n !== '')) {
        spawnSync('docker', ['rm', '-f', '-v', name]);
      }
    });

    /** The argument list the host's forced command builds for an approved export (export_entry.py). */
    function hostArgv(outDir: string, flagDir: string, auditPath: string): string[] {
      return [
        '--grant-lane',
        'consented',
        '--grant-reference',
        `consent-${RUN}`,
        '--descriptor',
        join(work, 'unused.descriptor.json'),
        '--age-recipient',
        recipient,
        '--promotion-recipient',
        recipient,
        '--requested-by',
        'promotion-controller',
        '--delivered-to',
        'ops1',
        '--dest-dir',
        outDir,
        '--flag-dir',
        flagDir,
        '--audit-log',
        auditPath,
        '--loopback-port',
        '18123',
        '--erasure-date',
        '2027-01-03',
        '--carry-media-files',
        '--approval-slug',
        DEMO_SLUG,
        '--approval-demo-id',
        DEMO_ID,
        '--approval-attempt',
        `attempt-${RUN}`,
        '--approval-promotion',
        `cb-${RUN}`,
        '--approval-recipient',
        recipient,
      ];
    }

    const cliEnv = () => ({
      ...process.env,
      PATH: `${shimDir}:${process.env.PATH}`,
      TMPDIR: join(work, 'tmp'),
    });

    it('exports the demo, opens with the matching key, and leaves no plaintext on the host', () => {
      mkdirSync(join(work, 'tmp'), { recursive: true });
      const outDir = join(work, 'out');
      const flagDir = join(work, 'flags');
      const run = spawnSync(
        process.execPath,
        [CLI as string, ...hostArgv(outDir, flagDir, join(work, 'audit.jsonl'))],
        {
          env: cliEnv(),
          encoding: 'utf8',
          maxBuffer: 64 << 20,
        }
      );
      expect(run.stderr, 'cli stderr').toBe('');
      expect(run.status, 'cli exit').toBe(0);
      const wrote = run.stdout.match(/export-bundler: wrote (\S+)/)?.[1];
      expect(wrote).toBeDefined();
      expect(run.stdout).toMatch(/export-bundler: sha256 [0-9a-f]{64}/);

      const cipher = readFileSync(wrote as string);
      expect(cipher.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
      const plain = sh(
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '-v',
          `${keyDir}:/w`,
          AGE_IMAGE as string,
          'age',
          '-d',
          '-i',
          '/w/key.txt',
        ],
        cipher
      );
      const entries = readTar(plain);
      const bundle = openBundle(entries);
      expect(bundle.counts.members).toBe(4);
      expect(bundle.memberTiers.length).toBe(1);
      expect(bundle.mediaFiles.map((f) => f.path)).toEqual(
        expect.arrayContaining([
          'content/images/2026/12/hero.png',
          'content/files/2026/12/guide.pdf',
          'content/media/2026/12/clip.mp4',
          'content/media/2026/12/voice.mp3',
        ])
      );

      // Members: the free one on both newsletters, the unsubscribed and the suppressed on none.
      const membersJson = JSON.parse(
        entries.find((f) => f.name === 'members.json')!.data.toString('utf8')
      ) as {
        members: { email: string; subscriptions: unknown[] }[];
      };
      const subs = (prefix: string) =>
        membersJson.members.find((m) => m.email.startsWith(prefix))!.subscriptions.length;
      expect(subs(`cb-free-${RUN}`)).toBe(2);
      expect(subs(`cb-unsub-${RUN}`)).toBe(0);
      expect(subs(`cb-supp-${RUN}`)).toBe(0);

      // Comments: the count is in the manifest; no comment text is in the bundle.
      const manifest = JSON.parse(
        entries.find((f) => f.name === 'manifest.json')!.data.toString('utf8')
      );
      const commentReport =
        JSON.stringify(manifest).match(/\{[^{}]*"name":"comments"[^{}]*\}/)?.[0] ?? '';
      expect(commentReport).toContain('"expected":3');
      expect(entries.some((f) => String(f.data).includes('CB_PUBLISHED'))).toBe(false);
      expect(entries.some((f) => String(f.data).includes('CB_HIDDEN'))).toBe(false);
      expect(entries.some((f) => String(f.data).includes('CB_POST'))).toBe(true);

      // Nothing plain on the host: the output, the temporary directory, the flag directory.
      expect(plaintextIn([outDir, join(work, 'tmp'), flagDir])).toBeUndefined();
    }, 900_000);

    it('leaves no plaintext on the host when the CLI is killed half way', async () => {
      const outDir = join(work, 'out-killed');
      const tmp = join(work, 'tmp-killed');
      mkdirSync(tmp, { recursive: true });
      const child = spawn(
        process.execPath,
        [CLI as string, ...hostArgv(outDir, join(work, 'flags-k'), join(work, 'audit-k.jsonl'))],
        {
          env: { ...cliEnv(), TMPDIR: tmp },
        }
      );
      await new Promise((r) => setTimeout(r, 4000));
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => child.on('exit', () => resolve()));
      expect(plaintextIn([outDir, tmp])).toBeUndefined();
    }, 900_000);

    it('refuses a demo export whose gate names another demo, before it reads anything', () => {
      const run = spawnSync(
        process.execPath,
        [
          CLI as string,
          ...hostArgv(join(work, 'out-x'), join(work, 'flags-x'), join(work, 'audit-x.jsonl')).map(
            (v, i, a) => (a[i - 1] === '--approval-slug' ? 'demo-9' : v)
          ),
        ],
        {
          env: cliEnv(),
          encoding: 'utf8',
        }
      );
      expect(run.status).not.toBe(0);
      expect(run.stdout).not.toMatch(/wrote /);
    }, 900_000);
  }
);
