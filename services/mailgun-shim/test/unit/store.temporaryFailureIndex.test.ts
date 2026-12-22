import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStore } from '../../src/store.js';

const INDEX = 'idx_events_recipient_time';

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

  function planOf(query: string, params: unknown[]): string {
    const raw = new Database(file, { readonly: true });
    try {
      const rows = raw.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as Array<{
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

  it('the latest delivery lookup uses the index', () => {
    const plan = planOf(
      "SELECT max(timestamp) FROM events WHERE domain = ? AND recipient = ? AND type = 'delivered'",
      ['tenant.example.com', 'member@example.com']
    );
    expect(plan).toContain(INDEX);
  });

  it('the failure walk uses the index', () => {
    const plan = planOf(
      `SELECT DISTINCT coalesce('q:' || queue_id, 'e:' || email_id, 'v:' || seq) AS key
         FROM events
        WHERE domain = ? AND recipient = ? AND type = 'failed' AND severity = 'temporary'
          AND timestamp > ?
        LIMIT 5`,
      ['tenant.example.com', 'member@example.com', 0]
    );
    expect(plan).toContain(INDEX);
  });
});
