import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ExportShapeError,
  TRIAL_TITLE_PLACEHOLDER,
  rewriteExport,
  type UploadMap,
} from '../../src/promotionRewrite.js';

const DEMO = 'https://demo.ghost.test/';

const FIXTURE = new URL('../fixtures/promotionRewrite/', import.meta.url);

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE), 'utf8')) as unknown;
}

const demo = readJson('demo-export.json');
const uploads: UploadMap = new Map(
  Object.entries(readJson('uploads.json') as Record<string, string>)
);
const OWNER = 'u-tenant-owner';

type Rows = Record<string, Record<string, unknown>[]>;

function data(exported: unknown): Rows {
  const root = exported as { db: { data: Rows }[] };
  return root.db[0]!.data;
}

function rewrite(leaveOut?: readonly string[]) {
  return rewriteExport(demo, { uploads, demoAddress: DEMO, ownerId: OWNER, leaveOut });
}

/** Each differing `table.column` (and row id) between two exports, for a golden check to name. */
function differingFields(actual: unknown, expected: unknown): string[] {
  const a = data(actual);
  const e = data(expected);
  const tables = new Set([...Object.keys(a), ...Object.keys(e)]);
  const out: string[] = [];
  for (const table of tables) {
    const left = a[table] ?? [];
    const right = e[table] ?? [];
    left.forEach((row, i) => {
      for (const column of new Set([...Object.keys(row), ...Object.keys(right[i] ?? {})])) {
        if (JSON.stringify(row[column]) !== JSON.stringify(right[i]?.[column])) {
          out.push(`${table}.${column}`);
        }
      }
    });
  }
  return [...new Set(out)].sort();
}

describe('rewriteExport', () => {
  it('matches the golden export for the fixture', () => {
    const expected = readJson('expected.json');
    expect(differingFields(rewrite().export, expected)).toEqual([]);
    expect(rewrite().export).toEqual(expected);
  });

  it('lists the one content path the upload did not answer, by reference, and leaves it as it is', () => {
    const { export: out, unanswered } = rewrite();
    expect(unanswered).toEqual(['__GHOST_URL__/content/images/2026/11/missing.png']);
    expect(JSON.stringify(out)).toContain('__GHOST_URL__/content/images/2026/11/missing.png');
  });

  it('leaves no demo origin or answered content path in any rewritten field', () => {
    const text = JSON.stringify(rewrite().export);
    expect(text).not.toContain('demo.ghost.test');
    expect(text).not.toContain('my%20photo');
    expect(text).not.toContain('images/2026/11/hero.jpg');
    expect(text.match(/__GHOST_URL__\/content\//g)).toHaveLength(1);
  });

  it('replaces a file name with regular-expression characters by exact text', () => {
    const lexical = data(rewrite().export).posts![0]!.lexical as string;
    expect(lexical).toContain('https://media.example.test/t-fixture/my-photo-1.jpg');
    expect(lexical).not.toContain('my photo (1).JPG');
  });

  it('replaces a percent-encoded spelling of a file name', () => {
    const html = data(rewrite().export).posts![0]!.html as string;
    expect(html).toContain('https://media.example.test/t-fixture/my-photo-1.jpg');
    expect(html).not.toContain('%20');
  });

  it('removes every demo user and their role rows, so no staff rides along', () => {
    const out = data(rewrite().export);
    expect(out).not.toHaveProperty('users');
    const users = (out.roles_users ?? []).map((r) => r.user_id);
    expect(users).toEqual([]);
    expect(out.permissions_users).toEqual([]);
    expect(out.roles).toHaveLength(3);
  });

  it('points every post creator and author at the tenant owner, one author per post', () => {
    const out = data(rewrite().export);
    expect(out.posts![0]).toMatchObject({ created_by: OWNER, updated_by: OWNER });
    expect(out.posts_authors).toEqual([
      { id: 'pa-1', post_id: 'post-1', author_id: OWNER, sort_order: 0 },
    ]);
  });

  it('drops the settings the tenant owns and keeps the rest with the origin rewritten', () => {
    const settings = data(rewrite().export).settings!;
    const keys = settings.map((s) => s.key);
    expect(keys).toEqual(['title', 'navigation', 'logo', 'og_image']);
    const navigation = settings.find((s) => s.key === 'navigation')!.value as string;
    expect(navigation).toContain('__GHOST_URL__/about/');
  });

  describe('the title and tagline', () => {
    const kept = (key: string, value: unknown): unknown => {
      const settings = [
        { id: 'word', key, value },
        { id: 'nav', key: 'navigation', value: '[]' },
      ];
      const { export: out } = rewriteExport(
        { db: [{ data: { settings } }] },
        { uploads, demoAddress: DEMO, ownerId: OWNER }
      );
      const rows = data(out).settings!;
      expect(rows.some((r) => r.key === 'navigation')).toBe(true);
      return rows.find((r) => r.key === key)?.value;
    };

    it.each(['title', 'description'])('brings over the %s the editor wrote', (key) => {
      expect(kept(key, 'EDITED Ñ')).toBe('EDITED Ñ');
    });

    it.each([
      ['title', ''],
      ['title', TRIAL_TITLE_PLACEHOLDER],
      ['description', ''],
      ['description', '  '],
      ['description', null],
      // Ghost's own default, which a trial built before its tagline was blanked still holds.
      ['description', 'Thoughts, stories and ideas'],
    ])('drops a %s the editor never wrote (%j), so the sign-up’s stays', (key, value) => {
      expect(kept(key, value)).toBeUndefined();
    });

    it('names the placeholder the broker gives a trial', () => {
      const broker = readFileSync(
        new URL('../../../broker/src/ghostAdmin/client.ts', import.meta.url),
        'utf8'
      );
      expect(broker).toContain(`SITE_TITLE_PLACEHOLDER = '${TRIAL_TITLE_PLACEHOLDER}'`);
    });
  });

  it('does not change its input', () => {
    const before = JSON.stringify(demo);
    rewrite();
    expect(JSON.stringify(demo)).toBe(before);
  });

  it('refuses an export without db[0].data, and an empty tenant owner', () => {
    expect(() => rewriteExport({}, { uploads, demoAddress: DEMO, ownerId: OWNER })).toThrow(
      ExportShapeError
    );
    expect(() => rewriteExport(null, { uploads, demoAddress: DEMO, ownerId: OWNER })).toThrow(
      ExportShapeError
    );
    expect(() =>
      rewriteExport({ db: [{}] }, { uploads, demoAddress: DEMO, ownerId: OWNER })
    ).toThrow(ExportShapeError);
    expect(() => rewriteExport(demo, { uploads, demoAddress: DEMO, ownerId: '  ' })).toThrow(
      TypeError
    );
  });

  describe('control case: a field left out of the rewrite fails the golden check', () => {
    it('names og_image on posts_meta when og_image is left out', () => {
      const golden = readJson('expected.json');
      const sabotaged = rewrite(['posts_meta.og_image']).export;
      expect(differingFields(sabotaged, golden)).toEqual(['posts_meta.og_image']);
    });

    it('still finds no og_image mismatch when it is not left out', () => {
      const golden = readJson('expected.json');
      expect(differingFields(rewrite().export, golden)).not.toContain('posts_meta.og_image');
    });
  });

  it('refuses an empty demo address rather than rewriting nothing', () => {
    expect(() => rewriteExport(demo, { uploads, demoAddress: '  ', ownerId: OWNER })).toThrow(
      TypeError
    );
  });

  it('refuses a demo address that is not an http or https origin', () => {
    for (const bad of [
      'ftp://demo.ghost.test/',
      'demo.ghost.test',
      'https://demo.ghost.test/about/',
    ]) {
      expect(() => rewriteExport(demo, { uploads, demoAddress: bad, ownerId: OWNER })).toThrow(
        TypeError
      );
    }
  });

  // A real-shaped demo: the same export on another host, rewritten from its own address.
  it.each([
    'https://demo.example.test/',
    'https://demo.example.test',
    'http://demo.example.test/',
    'http://demo.example.test',
    'https://demo.example.test:2368/',
    'http://demo.example.test:2368',
  ])('rewrites a demo on its own host when its address is %s', (address) => {
    const onOtherHost = JSON.parse(
      JSON.stringify(demo).replaceAll('demo.ghost.test', 'demo.example.test')
    ) as unknown;
    const { export: out } = rewriteExport(onOtherHost, {
      uploads,
      demoAddress: address,
      ownerId: OWNER,
    });
    expect(JSON.stringify(out)).not.toContain('demo.example.test');
    expect(out).toEqual(readJson('expected.json'));
  });

  // Every text field of every Ghost table holds a demo link; none may survive the rewrite.
  it('leaves no demo link in any text field of any table Ghost 6.79.0 has', () => {
    const { _source: _unused, ...fields } = readJson('ghost-text-fields.json') as Record<
      string,
      string[] | string
    >;
    const link = 'https://demo.ghost.test/content/images/2026/11/x.png';
    const tables: Rows = {};
    for (const [table, columns] of Object.entries(fields)) {
      if (!Array.isArray(columns)) continue;
      tables[table] = [Object.fromEntries(columns.map((column) => [column, link]))];
    }
    tables.settings = [
      { id: 'nav', key: 'secondary_navigation', value: `[{"label":"Home","url":"${link}"}]` },
    ];
    const { export: out } = rewriteExport(
      { db: [{ data: tables }] },
      { uploads, demoAddress: DEMO, ownerId: OWNER }
    );
    expect(JSON.stringify(out)).not.toContain('demo.ghost.test');
  });

  // A longer host that begins with the demo's is another site: its links stay as they are.
  describe('demo host matched whole', () => {
    const containers: [name: string, wrap: (link: string) => string][] = [
      ['JSON', (link) => `{"url":"${link}"}`],
      ['HTML', (link) => `<a href="${link}">read</a>`],
      ['plain text', (link) => `see ${link} for more`],
    ];
    const longer = [
      'https://demo.example.com/story',
      'https://demo.example-two/story',
      'https://my-demo.example/story',
    ];
    it.each(containers)('leaves longer hosts alone and rewrites the demo, in %s', (_name, wrap) => {
      const row = {
        posts: [
          {
            id: 'p1',
            html: [...longer, 'https://demo.example/story'].map(wrap).join(' '),
          },
        ],
      };
      const { export: out } = rewriteExport(
        { db: [{ data: row }] },
        { uploads: new Map(), demoAddress: 'https://demo.example/', ownerId: OWNER }
      );
      const html = (out as { db: { data: Rows }[] }).db[0]!.data.posts![0]!.html as string;
      for (const link of longer) expect(html).toContain(link);
      expect(html).toContain('__GHOST_URL__/story');
      expect(html.match(/__GHOST_URL__/g)).toHaveLength(1);
    });
  });
});

describe('rewriteExport: every post keeps an author', () => {
  it('gives a post with no author row the owner as its author', () => {
    const demo = {
      db: [
        {
          data: {
            posts: [
              { id: 'with', created_by: 'x' },
              { id: 'without', created_by: 'x' },
            ],
            posts_authors: [{ id: 'a1', post_id: 'with', author_id: 'x', sort_order: 0 }],
          },
        },
      ],
    };
    const { export: out } = rewriteExport(demo, {
      uploads: new Map(),
      demoAddress: DEMO,
      ownerId: 'owner-1',
    });
    const links = (
      out as { db: { data: { posts_authors: { post_id: string; author_id: string }[] } }[] }
    ).db[0]!.data.posts_authors;
    expect(links.map((l) => [l.post_id, l.author_id])).toEqual([
      ['with', 'owner-1'],
      ['without', 'owner-1'],
    ]);
  });
});
