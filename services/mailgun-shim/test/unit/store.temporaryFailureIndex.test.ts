import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSqliteStore,
  latestDeliveryQuery,
  temporaryFailureKeysQuery,
} from '../../src/store.js';

const INDEX = 'idx_events_recipient_time';
const DOMAIN = 'tenant.example.com';
const ADDRESS = 'member@example.com';

describe('the temporary-failure walk is served by an index', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shim-index-test-'));
    file = join(dir, 'store.sqlite');
    createSqliteStore(file).close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** The plan SQLite gives the statement the store itself builds, not a copy of its text. */
  function planOf(
    build: (q: Parameters<typeof temporaryFailureKeysQuery>[0]) => {
      toSQL(): { sql: string; params: unknown[] };
    }
  ): string {
    const raw = new Database(file, { readonly: true });
    try {
      const { sql, params } = build(drizzle<Record<string, never>>(raw)).toSQL();
      const rows = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
        detail: string;
      }>;
      return rows.map((row) => row.detail).join('\n');
    } finally {
      raw.close();
    }
  }

  it('the index exists on (domain, recipient, timestamp)', () => {
    const raw = new Database(file, { readonly: true });
    try {
      const columns = raw.pragma(`index_info(${INDEX})`) as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).toEqual(['domain', 'recipient', 'timestamp']);
    } finally {
      raw.close();
    }
  });

  it('the latest delivery lookup the store runs uses the index', () => {
    const plan = planOf((q) => latestDeliveryQuery(q, DOMAIN, ADDRESS));
    expect(plan).toContain(INDEX);
  });

  it('the failure walk the store runs uses the index', () => {
    const plan = planOf((q) => temporaryFailureKeysQuery(q, DOMAIN, ADDRESS, 0));
    expect(plan).toContain(INDEX);
  });
});
