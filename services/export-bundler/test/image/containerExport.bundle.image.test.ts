// The full bundle, from a demo's own container, through the bundle's own checks.
//
// The branch image runs as the demo would: a real Ghost on a real MySQL, seeded
// with tiers, members on a tier, comments, a newsletter and media of each kind.
// The export runs inside that container (no login), the media is read through
// the same throwaway reader the demo uses, the bundle is encrypted with the
// pinned age in the test-only image, decrypted, and read back through openBundle.
//
// Usage (one Docker-heavy run at a time):
//   IMAGE=ghost-platform:5357 AGE_IMAGE=ghost-platform:5357-age \
//   PROGRAM=/path/to/dist/program.js npx vitest run test/image/containerExport.bundle.image.test.ts
// Without the three variables the suite is skipped.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContainerExportClient, dockerExecRunner } from '../../src/containerExport/client.js';
import { collectExtensions } from '../../src/extensions.js';
import { buildManifest, sidecarOf } from '../../src/manifest.js';
import { buildTar } from '../../src/archive.js';
import { openBundle, readTar } from '../../src/bundleReader.js';
import { createContainerMediaSource } from '../../src/mediaSource.js';
import { recipientFingerprint } from '../../src/ageEncryption.js';

const IMAGE = process.env.IMAGE;
const AGE_IMAGE = process.env.AGE_IMAGE;
// The container's own identity, set on its environment and checked by the program against the gate.
const DEMO_ID = 'demo-uuid-1';

/** Runs a statement through Ghost's own knex connection inside the container (no raw SQL in this file). */
function db(container: string, statements: string): void {
  docker(
    'exec',
    container,
    'node',
    '-e',
    `const r=require('module').createRequire('/var/lib/ghost/current/package.json');const k=r('/var/lib/ghost/current/core/server/data/db/connection.js');(async()=>{${statements};await k.destroy()})().catch(e=>{console.error(e.message);process.exit(1)})`
  );
}

/** The gate the host would pass for this export, with one field changed when a probe needs it. */
function gateFor(recipient: string, over: Record<string, string> = {}): object {
  return {
    slug: 'demo-1',
    demoId: DEMO_ID,
    promotionId: `cb-${RUN}`,
    attemptId: `attempt-${RUN}`,
    recipient,
    ...over,
  };
}

const PROGRAM = process.env.PROGRAM;
const HARNESS = new URL('../../../../test/test-support/ghost-container.mjs', import.meta.url)
  .pathname;
const ADMIN_HARNESS = new URL('../../../../test/test-support/ghost-admin.mjs', import.meta.url)
  .pathname;
const RUN = randomBytes(4).toString('hex');
const PASSWORD = `Xk9-bundle-${RUN}`;
const MYSQL_ROOT = `root-${randomBytes(6).toString('hex')}`;
const NOW = '2026-12-20T10:00:00Z';

function sh(cmd: string, args: string[], input?: Buffer): string {
  const run = spawnSync(cmd, args, { encoding: 'utf8', input });
  if (run.status !== 0)
    throw new Error(`${cmd} ${args[0]} failed (${run.status}): ${run.stderr.slice(0, 300)}`);
  return run.stdout;
}

const docker = (...args: string[]) => sh('docker', args);

/** The JSON body of an admin response, or a failure that names the route. */
/** A deterministic 24-character hex id for a test row. */
function hex(run: string, n: number): string {
  return (run.padEnd(16, '0') + String(n).padStart(8, '0')).slice(0, 24);
}

function body(res: { status: number; text: string }, route: string): any {
  if (res.status >= 300)
    throw new Error(`${route} answered ${res.status}: ${res.text.slice(0, 900)}`);
  return JSON.parse(res.text);
}

describe.skipIf(!IMAGE || !AGE_IMAGE || !PROGRAM)(
  'a demo bundle from its own container, through openBundle',
  () => {
    let mysqlName = '';
    let ghostName = '';
    let volume = '';
    let work = '';
    let ghost: { name: string; remove: () => void };
    let admin: any;
    let bundleTar: Buffer;
    let freeId = '';

    beforeAll(async () => {
      work = mkdtempSync(join(tmpdir(), `bundle-${RUN}-`));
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
        GhostContainer: { start: (e: Record<string, string>) => Promise<typeof ghost> };
      };
      const adminHarness = (await import(ADMIN_HARNESS)) as { GhostAdmin: new (c: unknown) => any };
      ghost = await harness.GhostContainer.start({
        BRANCHLEFT_DEMO_SLUG: 'demo-1',
        BRANCHLEFT_DEMO_ID: DEMO_ID,
        database__client: 'mysql2',
        database__connection__host: ip,
        database__connection__user: 'root',
        database__connection__password: MYSQL_ROOT,
        database__connection__database: 'ghost',
      });
      ghostName = ghost.name;
      volume = docker(
        'inspect',
        '-f',
        '{{range .Mounts}}{{if eq .Destination "/var/lib/ghost/content"}}{{.Name}}{{end}}{{end}}',
        ghostName
      ).trim();
      admin = new adminHarness.GhostAdmin(ghost);
      await admin.setupOwner({
        email: `owner-${RUN}@example.test`,
        password: PASSWORD,
        siteTitle: 'CB_SITE',
      });

      // Media of each kind, placed where Ghost keeps it: referenced, not sent, unreferenced, and a resized variant.
      const files: [string, string][] = [
        ['images/2026/12/hero.png', 'HERO'],
        ['files/2026/12/guide.pdf', 'GUIDE'],
        ['media/2026/12/clip.mp4', 'CLIP'],
        ['images/2026/12/unused.png', 'UNUSED'],
        ['images/size/w600/hero.png', 'RESIZED'],
      ];
      for (const [rel, body] of files) {
        const local = join(work, rel.replace(/\//g, '_'));
        writeFileSync(local, body);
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
      // Ghost's default newsletter is the demo's only one: a demo with more is refused by name.
      body(
        await admin.call('POST', '/posts/?source=html', {
          posts: [
            {
              slug: 'cb-post',
              title: 'CB_POST',
              status: 'published',
              html: `<p>CB_BODY</p><a href="__GHOST_URL__/content/files/2026/12/guide.pdf">guide</a><video src="__GHOST_URL__/content/media/2026/12/clip.mp4"></video>`,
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
      const memberSpecs = [
        {
          key: 'free',
          email: `cb-free-${RUN}@example.test`,
          name: 'CB_FREE',
          note: 'CB_NOTE',
          labels: [{ name: 'cb-label' }],
        },
        { key: 'unsub', email: `cb-unsub-${RUN}@example.test`, name: 'CB_UNSUB', newsletters: [] },
        { key: 'paid', email: `cb-paid-${RUN}@example.test`, name: 'CB_PAID' },
      ];
      // Ghost takes one member per request.
      for (const { key: _k, ...member } of memberSpecs) {
        body(await admin.call('POST', '/members/', { members: [member] }), 'create member');
      }
      const listed = body(await admin.call('GET', '/members/?limit=all'), 'list members')
        .members as { id: string; email: string }[];
      const idOf = (prefix: string) => listed.find((m) => m.email.startsWith(prefix))!.id;
      const paidId = idOf(`cb-paid-${RUN}`);
      freeId = idOf(`cb-free-${RUN}`);
      const postId = body(await admin.call('GET', '/posts/?filter=slug:cb-post'), 'find post')
        .posts[0].id;
      // Tier and comment rows are written through Ghost's own database connection inside the container:
      // the admin API has no route for a member's paid tier without Stripe, nor for a comment or a report.
      db(
        ghostName,
        `await k('members_products').insert({ id: '${hex(RUN, 1)}', member_id: '${paidId}', product_id: '${tierId}' })`
      );
      db(
        ghostName,
        `await k('comments').insert([` +
          `{ id: '${hex(RUN, 2)}', post_id: '${postId}', member_id: '${freeId}', status: 'published', html: '<p>CB_PUBLISHED</p>', created_at: new Date(), updated_at: new Date() },` +
          `{ id: '${hex(RUN, 3)}', post_id: '${postId}', member_id: '${freeId}', status: 'hidden', html: '<p>CB_HIDDEN</p>', created_at: new Date(), updated_at: new Date() },` +
          `{ id: '${hex(RUN, 4)}', post_id: '${postId}', member_id: '${freeId}', status: 'deleted', html: '<p>CB_DELETED</p>', created_at: new Date(), updated_at: new Date() },` +
          `{ id: '${hex(RUN, 5)}', post_id: '${postId}', member_id: '${paidId}', status: 'published', html: '<p>CB_REPORTED</p>', created_at: new Date(), updated_at: new Date() }])`
      );
      db(
        ghostName,
        `await k('comment_reports').insert({ id: '${hex(RUN, 6)}', comment_id: '${hex(RUN, 5)}', member_id: '${freeId}', created_at: new Date(), updated_at: new Date() })`
      );
    }, 900_000);

    afterAll(() => {
      try {
        ghost?.remove();
      } catch {
        /* gone */
      }
      spawnSync('docker', ['rm', '-f', '-v', mysqlName]);
    });

    it('exports every part, carries and reports every media kind, and opens through openBundle', async () => {
      const program = readFileSync(PROGRAM as string, 'utf8');
      // The demo's one-time recipient is made in the test image before the export: the export is bound to it.
      const keyDir = join(work, 'age');
      mkdirSync(keyDir, { recursive: true });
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
      const recipient =
        readFileSync(join(keyDir, 'key.txt'), 'utf8').match(/public key: (age1\S+)/)?.[1] ?? '';
      expect(recipient).toMatch(/^age1/);
      // The host's approval gate is stood in for here; the real one reads the owner's record on the demo host.
      const client = createContainerExportClient({
        grant: { lane: 'consented', reference: `cb-${RUN}` },
        approval: { verify: async () => undefined },
        binding: {
          demoSlot: 'demo-1',
          demoId: DEMO_ID,
          promotionId: `cb-${RUN}`,
          attemptId: `attempt-${RUN}`,
          recipientKey: recipient,
        },
        run: dockerExecRunner(ghostName),
        program,
      });
      const contentFile = await client.fetchContentAndSettings('');
      const mediaTree = {
        source: createContainerMediaSource({
          runId: `cb-${RUN}`,
          image: IMAGE as string,
          user: 'node',
          volume,
        }),
        uploadCeilingBytes: 1024 * 1024 * 1024,
      };
      const extensions = await collectExtensions({
        client,
        mediaProbe: {
          head: async () => {
            throw new Error('the demo has no object-storage probe');
          },
        },
        baseUrl: '',
        tenantId: 'cbdemo',
        media: { baseUrl: null, erasureDate: '2027-01-31' },
        mediaTree,
        nowSeconds: Math.floor(Date.parse(NOW) / 1000),
        contentJson: contentFile.body.toString('utf8'),
      });
      const mediaExt = extensions.find((e) => e.mediaFiles !== undefined);
      expect(mediaExt, 'the media list was read').toBeDefined();
      const extensionFiles = extensions.flatMap((e) => e.files);

      const manifest = buildManifest(
        'cbdemo',
        NOW,
        {
          encrypted: true,
          format: 'age',
          recipient,
          recipientFingerprint: recipientFingerprint(recipient),
        },
        [
          { name: 'content', path: 'content_and_settings.json' },
          { name: 'post_analytics', path: 'post_analytics.csv' },
          ...extensionFiles
            .filter((f) => !f.name.startsWith('media/'))
            .map((f) => ({ name: f.name.replace(/\.(json|csv)$/, ''), path: f.name })),
        ],
        extensions.map((e) => e.report),
        undefined,
        mediaExt?.mediaFiles,
        null
      );
      const plain = buildTar(
        [
          { name: 'content_and_settings.json', data: contentFile.body },
          { name: 'post_analytics.csv', data: (await client.fetchPostAnalytics('')).body },
          ...extensionFiles,
          { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
        ],
        Math.floor(Date.parse(NOW) / 1000)
      );
      writeFileSync(join(keyDir, 'plain.tar'), plain);
      sh('docker', [
        'run',
        '--rm',
        '-v',
        `${keyDir}:/w`,
        AGE_IMAGE as string,
        'age',
        '-r',
        recipient,
        '-o',
        '/w/bundle.tar.age',
        '/w/plain.tar',
      ]);
      sh('docker', [
        'run',
        '--rm',
        '-v',
        `${keyDir}:/w`,
        AGE_IMAGE as string,
        'age',
        '-d',
        '-i',
        '/w/key.txt',
        '-o',
        '/w/out.tar',
        '/w/bundle.tar.age',
      ]);
      bundleTar = readFileSync(join(keyDir, 'out.tar'));

      const bundle = openBundle(readTar(bundleTar));
      expect(bundle.counts.posts).toBeGreaterThanOrEqual(1);
      expect(bundle.counts.members).toBe(3);
      expect(bundle.memberTiers.length).toBe(1);

      // Ghost's own members CSV is the ground truth for each member's subscription and labels.
      const own = (await admin.exportMembersCsv()).toString('utf8');
      const parse = (text: string) => {
        const [header, ...lines] = text.trim().split('\n');
        const cols = header!.split(',');
        return Object.fromEntries(
          lines.map((l) => {
            const cells = l.split(',');
            const row = Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
            return [row.email, row];
          })
        );
      };
      const ownRows = parse(own) as Record<string, Record<string, string>>;
      const ourRows = parse(bundle.membersCsv.toString('utf8')) as Record<
        string,
        Record<string, string>
      >;
      expect(Object.keys(ourRows).sort()).toEqual(Object.keys(ownRows).sort());
      for (const email of Object.keys(ownRows)) {
        expect(ourRows[email]?.subscribed_to_emails, email).toBe(
          ownRows[email]?.subscribed_to_emails
        );
        expect(ourRows[email]?.labels, email).toBe(ownRows[email]?.labels);
      }
      expect(ourRows[`cb-unsub-${RUN}@example.test`]?.subscribed_to_emails).toBe('false');

      // The comments: published, hidden and reported are carried, deleted is not, and the report is counted.
      const commentsEntry = readTar(bundleTar).find((f) => f.name === 'comments.json');
      const comments = JSON.parse(commentsEntry!.data.toString('utf8')) as {
        comments: { status: string; count: { reports: number } }[];
      };
      expect(comments.comments.map((c) => c.status).sort()).toEqual([
        'hidden',
        'published',
        'published',
      ]);
      expect(comments.comments.filter((c) => c.count.reports > 0).length).toBe(1);

      // The program refuses a gate for another demo, before it reads anything.
      const probe = dockerExecRunner(ghostName);
      await expect(probe(program, gateFor(recipient, { slug: 'demo-2' }))).rejects.toThrow(
        'foreign-demo'
      );
      await expect(probe(program, gateFor(recipient, { recipient: '' }))).rejects.toThrow(
        'blank-gate-field'
      );
      // A suppressed member and a second newsletter are carried, not refused.
      db(
        ghostName,
        `await k('members').where('email', 'like', 'cb-free-%').update({ email_disabled: 1 })`
      );
      await expect(probe(program, gateFor(recipient))).resolves.toEqual(expect.any(String));
      db(
        ghostName,
        `await k('members').where('email', 'like', 'cb-free-%').update({ email_disabled: 0 })`
      );
      // A Stripe customer is refused by name: a demo cannot connect Stripe.
      db(
        ghostName,
        `await k('members_stripe_customers').insert({ id: '${hex(RUN, 8)}', member_id: '${freeId}', customer_id: 'cus_test', name: 'x', email: 'x', created_at: new Date(), updated_at: new Date() })`
      );
      await expect(probe(program, gateFor(recipient))).rejects.toThrow(
        'stripe-not-possible-on-demo'
      );
      db(ghostName, `await k('members_stripe_customers').where('customer_id', 'cus_test').del()`);
      const sidecar = sidecarOf(manifest);
      expect(sidecar.mediaFiles?.carried).toBe(2); // hero image and the guide file
      expect(sidecar.mediaFiles?.notSent).toBe(1); // the clip under media
      expect(sidecar.mediaFiles?.unreferenced).toBe(1); // unused.png, not carried, counted
    }, 300_000);
  }
);
