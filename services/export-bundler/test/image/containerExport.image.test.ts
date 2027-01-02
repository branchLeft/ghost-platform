// Runs the in-container export against a real built Ghost image and a real MySQL,
// and compares it with Ghost's own exports from the same database.
//
// Usage (one Docker-heavy run at a time):
//   IMAGE=ghost-platform:ci PROGRAM=/path/to/dist/containerExport/program.js \
//     npx vitest run test/image/containerExport.image.test.ts
// Without IMAGE and PROGRAM the suite is skipped.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dockerExecRunner } from '../../src/containerExport/client.js';
import type { ContainerEnvelope } from '../../src/containerExport/program.js';

const IMAGE = process.env.IMAGE;
const PROGRAM = process.env.PROGRAM;
const REPO_TEST_SUPPORT = new URL('../../../../test/test-support/', import.meta.url).pathname;
const HARNESS = `${REPO_TEST_SUPPORT}ghost-container.mjs`;
const ADMIN_HARNESS = `${REPO_TEST_SUPPORT}ghost-admin.mjs`;
const PASSWORD = `Xk9-container-export-${randomBytes(4).toString('hex')}`;
const MYSQL_ROOT = `root-${randomBytes(6).toString('hex')}`;

function docker(...args: string[]): string {
  const run = spawnSync('docker', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`docker ${args[0]} failed: ${run.stderr.slice(0, 300)}`);
  return run.stdout.trim();
}

const members = [
  { email: 'ce-free@example.test', name: 'CE_FREE', note: 'CE_NOTE_FREE', labels: ['ce-label-a'] },
  { email: 'ce-paid@example.test', name: 'CE_PAID', note: 'CE_NOTE_PAID', labels: [] },
  { email: 'ce-comp@example.test', name: 'CE_COMP', note: 'CE_NOTE_COMP', labels: ['ce-label-b'] },
];

describe.skipIf(!IMAGE || !PROGRAM)(
  'the in-container export against a real Ghost and MySQL',
  () => {
    let mysqlName = '';
    let ghost: { name: string; request: (...a: unknown[]) => Promise<unknown>; remove: () => void };
    let admin: {
      createTag: (t: unknown) => Promise<void>;
      createPost: (p: unknown) => Promise<void>;
      createMember: (m: unknown) => Promise<void>;
      call: (method: string, path: string, body?: unknown) => Promise<{ status: number }>;
      exportContent: () => Promise<Buffer>;
      exportMembersCsv: () => Promise<Buffer>;
      listMembers: () => Promise<{ email: string }[]>;
    };
    let envelope: ContainerEnvelope;

    beforeAll(async () => {
      mysqlName = `ce-mysql-${randomBytes(4).toString('hex')}`;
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
        if (
          spawnSync(
            'docker',
            [
              'exec',
              mysqlName,
              'mysqladmin',
              'ping',
              '-h',
              '127.0.0.1',
              '-uroot',
              `-p${MYSQL_ROOT}`,
            ],
            { encoding: 'utf8' }
          ).status === 0
        )
          break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      const ip = docker(
        'inspect',
        '-f',
        '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
        mysqlName
      );
      const { GhostContainer } = (await import(HARNESS)) as {
        GhostContainer: { start: (env: Record<string, string>) => Promise<typeof ghost> };
      };
      const { GhostAdmin } = (await import(ADMIN_HARNESS)) as {
        GhostAdmin: new (
          c: unknown
        ) => typeof admin & { setupOwner: (o: unknown) => Promise<void> };
      };
      ghost = await GhostContainer.start({
        BRANCHLEFT_DEMO_SLUG: 'demo-1',
        BRANCHLEFT_DEMO_ID: 'demo-uuid-1',
        database__client: 'mysql2',
        database__connection__host: ip,
        database__connection__user: 'root',
        database__connection__password: MYSQL_ROOT,
        database__connection__database: 'ghost',
      });
      const owner = new GhostAdmin(ghost);
      await owner.setupOwner({
        email: 'owner-ce@example.test',
        password: PASSWORD,
        siteTitle: 'CE_SITE',
      });
      admin = owner;
      await admin.createTag({ slug: 'ce-tag', name: 'CE_TAG' });
      await admin.createPost({
        slug: 'ce-post',
        title: 'CE_POST',
        status: 'published',
        html: '<p>CE_POST_BODY</p>',
        tags: [{ slug: 'ce-tag' }],
      });
      await admin.createPost({
        slug: 'ce-draft',
        title: 'CE_DRAFT',
        status: 'draft',
        html: '<p>CE_DRAFT_BODY</p>',
      });
      const page = await admin.call('POST', '/pages/?source=html', {
        pages: [
          { slug: 'ce-page', title: 'CE_PAGE', status: 'published', html: '<p>CE_PAGE_BODY</p>' },
        ],
      });
      if (page.status !== 201) throw new Error(`create page answered ${page.status}`);
      for (const m of members)
        await admin.createMember({
          email: m.email,
          name: m.name,
          note: m.note,
          labels: m.labels.map((name) => ({ name })),
        });
      const program = readFileSync(PROGRAM as string, 'utf8');
      envelope = JSON.parse(
        await dockerExecRunner(ghost.name)(program, {
          slug: 'demo-1',
          demoId: 'demo-uuid-1',
          promotionId: 'promo-1',
          attemptId: 'attempt-1',
          recipient: `age1${'q'.repeat(58)}`,
        })
      ) as ContainerEnvelope;
    }, 900_000);

    afterAll(() => {
      try {
        ghost?.remove();
      } catch {
        /* already gone */
      }
      if (mysqlName) spawnSync('docker', ['rm', '-f', '-v', mysqlName]);
    });

    it("exports every seeded post, page and tag, and every member with its labels, as Ghost's own export does", async () => {
      type Data = Record<string, { id?: string; slug?: string; type?: string }[]>;
      const own = JSON.parse((await admin.exportContent()).toString('utf8')) as {
        db: { data: Data }[];
      };
      const ours = JSON.parse(envelope.contentJson) as { db: { data: Data }[] };
      const ownData = own.db[0]!.data;
      const ourData = ours.db[0]!.data;
      const slugs = (rows: { slug?: string }[] | undefined) =>
        (rows ?? []).map((r) => r.slug).sort();
      // Posts and pages are both rows of `posts`, told apart by their type.
      expect(slugs(ourData.posts)).toEqual(slugs(ownData.posts));
      expect(ourData.posts?.filter((p) => p.type === 'page').length).toBe(
        ownData.posts?.filter((p) => p.type === 'page').length
      );
      expect(slugs(ourData.tags)).toEqual(slugs(ownData.tags));
      expect(slugs(ourData.tags)).toContain('ce-tag');
      expect((ownData.posts ?? []).find((p) => p.slug === 'ce-page')?.type).toBe('page');

      // Members: the same rows as Ghost's own members CSV, columns that matter compared cell by cell.
      const parse = (text: string) => {
        const [header, ...lines] = text.trim().split('\n');
        const cols = header!.split(',');
        return lines.map((l) =>
          Object.fromEntries(l.split(',').map((c, i) => [cols[i], c]))
        ) as Record<string, string>[];
      };
      const ownCsv = parse((await admin.exportMembersCsv()).toString('utf8'));
      const ourCsv = parse(envelope.membersCsv);
      const key = (r: Record<string, string>) =>
        `${r.email}|${r.name}|${r.note}|${r.labels}|${r.subscribed_to_emails}`;
      expect(ourCsv.map(key).sort()).toEqual(ownCsv.map(key).sort());
      expect(ourCsv.length).toBe(members.length);
      expect(envelope.membersTotal).toBe(members.length);
      expect(envelope.commentsTotal).toBe(0);
    }, 120_000);
  }
);
