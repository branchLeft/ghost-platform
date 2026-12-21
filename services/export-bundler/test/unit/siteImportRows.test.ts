import { describe, expect, it } from 'vitest';
import { deleteRowsById, deleteRowsNotIn, type Builder } from '../../src/siteImportRows.js';

type Row = Record<string, unknown>;

/**
 * A fake of the query builder: `where`, `whereIn` and `select` narrow what is awaited, and `del` logs
 * the table with the ids it was asked to delete. Only the calls the module makes are modelled.
 */
function fakeDb(tables: Record<string, Row[]>, log: string[]): Builder {
  return (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let ids: string[] = [];
    const query = {
      where(columns: Record<string, unknown>) {
        rows = rows.filter((r) => Object.entries(columns).every(([k, v]) => r[k] === v));
        return query;
      },
      whereIn(column: string, values: readonly string[]) {
        rows = rows.filter((r) => values.includes(String(r[column])));
        if (column === 'id') ids = [...values];
        return query;
      },
      select() {
        return query;
      },
      async del() {
        log.push(`${table}=${ids.join(',')}`);
      },
      then<T>(resolve: (value: Row[]) => T, reject: (reason: unknown) => T) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return query as unknown as ReturnType<Builder>;
  };
}

const RESTRICT_FK = {
  CONSTRAINT_SCHEMA: 'ghost',
  REFERENCED_TABLE_NAME: 'posts',
  TABLE_NAME: 'posts_authors',
  CONSTRAINT_NAME: 'fk_post',
  DELETE_RULE: 'RESTRICT',
};

const KEY_OF_RESTRICT_FK = {
  TABLE_SCHEMA: 'ghost',
  REFERENCED_TABLE_NAME: 'posts',
  TABLE_NAME: 'posts_authors',
  CONSTRAINT_NAME: 'fk_post',
  COLUMN_NAME: 'post_id',
};

describe('deleteRowsById', () => {
  it('deletes the rows that block a parent first, then the parent', async () => {
    const log: string[] = [];
    const db = fakeDb(
      {
        'information_schema.REFERENTIAL_CONSTRAINTS': [RESTRICT_FK],
        'information_schema.KEY_COLUMN_USAGE': [KEY_OF_RESTRICT_FK],
        posts_authors: [
          { id: 'a1', post_id: 'p1' },
          { id: 'a2', post_id: 'p2' },
        ],
      },
      log
    );
    await deleteRowsById(db, 'ghost', 'posts', ['p1']);
    expect(log).toEqual(['posts_authors=a1', 'posts=p1']);
  });

  it('leaves to the database a key that cascades rather than deleting its rows', async () => {
    const log: string[] = [];
    const db = fakeDb(
      {
        'information_schema.REFERENTIAL_CONSTRAINTS': [{ ...RESTRICT_FK, DELETE_RULE: 'CASCADE' }],
        'information_schema.KEY_COLUMN_USAGE': [KEY_OF_RESTRICT_FK],
        posts_authors: [{ id: 'a1', post_id: 'p1' }],
      },
      log
    );
    await deleteRowsById(db, 'ghost', 'posts', ['p1']);
    expect(log).toEqual(['posts=p1']);
  });

  it('does nothing for an empty list of ids', async () => {
    const log: string[] = [];
    await deleteRowsById(fakeDb({}, log), 'ghost', 'posts', []);
    expect(log).toEqual([]);
  });

  it('deletes in chunks of 500 ids', async () => {
    const log: string[] = [];
    const ids = Array.from({ length: 501 }, (_, i) => `p${i}`);
    await deleteRowsById(fakeDb({}, log), 'ghost', 'posts', ids);
    expect(log).toHaveLength(2);
    expect(log[0]?.split(',')).toHaveLength(500);
    expect(log[1]).toBe('posts=p500');
  });
});

describe('deleteRowsNotIn', () => {
  it('deletes every row whose id the keep list does not name', async () => {
    const log: string[] = [];
    const db = fakeDb({ posts: [{ id: '1' }, { id: '2' }, { id: '3' }] }, log);
    await deleteRowsNotIn(db, 'ghost', 'posts', ['2']);
    expect(log).toEqual(['posts=1,3']);
  });
});

describe('deleteRowsById with a shared cache', () => {
  it('reads a parent once when the cache is shared between calls', async () => {
    const log: string[] = [];
    const cache = new Map();
    const db = fakeDb(
      {
        'information_schema.REFERENTIAL_CONSTRAINTS': [RESTRICT_FK],
        'information_schema.KEY_COLUMN_USAGE': [KEY_OF_RESTRICT_FK],
        posts_authors: [{ id: 'a1', post_id: 'p1' }],
      },
      log
    );
    await deleteRowsById(db, 'ghost', 'posts', ['p1'], cache);
    await deleteRowsById(db, 'ghost', 'posts', ['p1'], cache);
    expect(cache.has('posts')).toBe(true);
    expect(log).toEqual(['posts_authors=a1', 'posts=p1', 'posts_authors=a1', 'posts=p1']);
  });
});
