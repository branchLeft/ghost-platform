/**
 * A scripted stand-in for Ghost's knex connection, through the query-builder surface only. Each table
 * (or `table as alias`) answers with the rows the test scripts for it; every chained call returns
 * the same query, and each write is recorded in `calls` as text, so a test can assert what was done.
 */
import type { Builder, Query } from '../../src/siteImportRows.js';

export type Script = Record<string, Record<string, unknown>[]>;

export interface FakeConnection extends Builder {
  client: { database(): string };
  transaction: (run: (trx: Builder) => Promise<void>) => Promise<void>;
  destroy: () => Promise<void>;
}

export function fakeConnection(script: Script = {}): { knex: FakeConnection; calls: string[] } {
  const calls: string[] = [];
  const builder = (table: string): Query => {
    const rows = (): Record<string, unknown>[] => script[table] ?? [];
    const query: Query = {
      where: () => query,
      whereIn: () => query,
      whereNotIn: () => query,
      join: () => query,
      count: () => query,
      select: () => query,
      max: () => query,
      orderBy: () => query,
      limit: () => query,
      offset: () => query,
      first: () => Promise.resolve(rows()[0]),
      insert: (inserted) => {
        calls.push(`insert ${table} ${inserted.length}`);
        return Promise.resolve(undefined);
      },
      del: () => {
        calls.push(`del ${table}`);
        return Promise.resolve(0);
      },
      then: (onFulfilled, onRejected) => Promise.resolve(rows()).then(onFulfilled, onRejected),
    };
    return query;
  };
  const knex: FakeConnection = Object.assign(builder, {
    client: { database: () => 'ghost' },
    transaction: async (run: (trx: Builder) => Promise<void>) => {
      calls.push('transaction');
      await run(builder);
    },
    destroy: async () => {
      calls.push('destroy');
    },
  });
  return { knex, calls };
}
