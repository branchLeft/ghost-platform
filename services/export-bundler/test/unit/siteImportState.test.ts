import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Builder } from '../../src/siteImportRows.js';
import {
  changeTimes,
  fileTimes,
  newestOf,
  stateLine,
  tableHashes,
} from '../../src/siteImportState.js';

type Row = Record<string, unknown>;

/**
 * A fake of the query builder for the calls the state reads make: `where`, `whereIn`, `select`,
 * `orderBy`, `limit`, `offset` and `max`. Rows are filtered, sorted by nothing (the module orders them
 * in the database), paged, and returned when awaited.
 */
function fakeDb(tables: Record<string, Row[]>): Builder {
  return (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let limit = Number.POSITIVE_INFINITY;
    let offset = 0;
    const query = {
      where(columns: Record<string, unknown>) {
        rows = rows.filter((r) => Object.entries(columns).every(([k, v]) => r[k] === v));
        return query;
      },
      whereIn(column: string, values: readonly string[]) {
        rows = rows.filter((r) => values.includes(String(r[column])));
        return query;
      },
      select() {
        return query;
      },
      orderBy() {
        return query;
      },
      limit(n: number) {
        limit = n;
        return query;
      },
      offset(n: number) {
        offset = n;
        return query;
      },
      max(spec: string) {
        const [column] = spec.split(' ');
        const values = rows.map((r) => r[column ?? '']).filter((v) => v !== undefined);
        const top = values.reduce<unknown>(
          (a, b) => (a === undefined || (b as string) > (a as string) ? b : a),
          undefined
        );
        return Promise.resolve([{ t: top }]);
      },
      then<T>(resolve: (value: Row[]) => T, reject: (reason: unknown) => T) {
        return Promise.resolve(rows.slice(offset, offset + limit)).then(resolve, reject);
      },
    };
    return query as unknown as ReturnType<Builder>;
  };
}

const TABLES = [
  { TABLE_SCHEMA: 'ghost', TABLE_NAME: 'posts', TABLE_TYPE: 'BASE TABLE' },
  { TABLE_SCHEMA: 'ghost', TABLE_NAME: 'ghost_writes', TABLE_TYPE: 'BASE TABLE' },
];

describe('newestOf', () => {
  it('is null when no time is given', () => {
    expect(newestOf([])).toBeNull();
    expect(newestOf([null, undefined])).toBeNull();
  });

  it('picks the newest of dates and database text, skipping unreadable values, as ISO text with an offset', () => {
    expect(
      newestOf([
        '2026-01-01 10:00:00',
        new Date('2026-01-02T00:00:00Z'),
        null,
        'not a time',
        '2025-12-31 23:00:00',
      ])
    ).toBe('2026-01-02T00:00:00.000+00:00');
  });

  it('is null when every value is unreadable', () => {
    expect(newestOf(['not a time'])).toBeNull();
  });
});

describe('stateLine', () => {
  it('writes one JSON line with the counts, the newest change and the hashes', () => {
    const line = stateLine({ posts: 2, pages: 1, members: 3 }, ['2026-01-01 00:00:00'], {
      posts: 'abc',
    });
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      counts: { posts: 2, pages: 1, members: 3 },
      newest: '2026-01-01T00:00:00.000+00:00',
      hashes: { posts: 'abc' },
    });
  });
});

describe('changeTimes', () => {
  it('returns the newest change time of each counted table and leaves out the named ones', async () => {
    const db = fakeDb({
      'information_schema.TABLES': TABLES,
      'information_schema.COLUMNS': [
        {
          TABLE_SCHEMA: 'ghost',
          TABLE_NAME: 'posts',
          COLUMN_NAME: 'updated_at',
          DATA_TYPE: 'datetime',
        },
        {
          TABLE_SCHEMA: 'ghost',
          TABLE_NAME: 'ghost_writes',
          COLUMN_NAME: 'updated_at',
          DATA_TYPE: 'datetime',
        },
      ],
      posts: [{ updated_at: '2026-01-01 00:00:00' }, { updated_at: '2026-03-01 00:00:00' }],
      ghost_writes: [{ updated_at: '2027-01-01 00:00:00' }],
    });
    expect(await changeTimes(db, 'ghost', ['ghost_writes'])).toEqual(['2026-03-01 00:00:00']);
  });
});

describe('tableHashes', () => {
  it('hashes each counted table, the same for the same rows, and different when a value changes', async () => {
    const columns = [
      { TABLE_SCHEMA: 'ghost', TABLE_NAME: 'posts', COLUMN_NAME: 'id', ORDINAL_POSITION: 1 },
      { TABLE_SCHEMA: 'ghost', TABLE_NAME: 'posts', COLUMN_NAME: 'title', ORDINAL_POSITION: 2 },
    ];
    const make = (title: string) =>
      fakeDb({
        'information_schema.TABLES': TABLES,
        'information_schema.COLUMNS': columns,
        posts: [
          { id: '1', title },
          { id: '2', title: 'b' },
        ],
      });
    const first = await tableHashes(make('a'), 'ghost', ['ghost_writes']);
    expect(Object.keys(first)).toEqual(['posts']);
    expect(first.posts).toMatch(/^[0-9a-f]{64}$/);
    expect(await tableHashes(make('a'), 'ghost', ['ghost_writes'])).toEqual(first);
    expect((await tableHashes(make('changed'), 'ghost', ['ghost_writes'])).posts).not.toBe(
      first.posts
    );
  });

  it('reads a table in pages of 1000 rows until a short page', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: String(i) }));
    const db = fakeDb({
      'information_schema.TABLES': [TABLES[0]!],
      'information_schema.COLUMNS': [
        { TABLE_SCHEMA: 'ghost', TABLE_NAME: 'posts', COLUMN_NAME: 'id', ORDINAL_POSITION: 1 },
      ],
      posts: rows,
    });
    const hashes = await tableHashes(db, 'ghost', []);
    expect(hashes.posts).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('fileTimes', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'site-state-files-'));
    mkdirSync(join(root, 'images', '2026'), { recursive: true });
    mkdirSync(join(root, 'themes'), { recursive: true });
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(join(root, 'images', '2026', 'a.png'), 'a');
    writeFileSync(join(root, 'themes', 't.css'), 't');
    writeFileSync(join(root, 'other', 'ignored.txt'), 'x');
    utimesSync(
      join(root, 'images', '2026', 'a.png'),
      new Date(0),
      new Date('2026-02-02T00:00:00Z')
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('returns the modification time of every file under the upload and theme folders only', async () => {
    const times = await fileTimes(root);
    expect(times).toHaveLength(2);
    expect(times.map((t) => t.toISOString())).toContain('2026-02-02T00:00:00.000Z');
  });

  it('returns nothing when no folder exists', async () => {
    expect(await fileTimes(join(root, 'missing'))).toEqual([]);
  });
});
