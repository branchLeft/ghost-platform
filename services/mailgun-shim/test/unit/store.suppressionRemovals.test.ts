import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, MIGRATIONS_FOLDER } from '../../src/migrate.js';
import { suppressionRemovals } from '../../src/schema.js';
import { createSqliteStore, type ShimStore } from '../../src/store.js';

const DOMAIN = 'tenant.example.com';
const ADDRESS = 'member@example.com';

/** The removal table's rows, read straight from the file, after the store is closed. */
function removalRows(
  file: string
): Array<{ domain: string; recipient: string; removed_at: number }> {
  const raw = new Database(file, { readonly: true });
  try {
    return drizzle(raw)
      .select({
        domain: suppressionRemovals.domain,
        recipient: suppressionRemovals.recipient,
        removed_at: suppressionRemovals.removedAt,
      })
      .from(suppressionRemovals)
      .all();
  } finally {
    raw.close();
  }
}

describe('suppression removals: the file and the sweep', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shim-removals-'));
    file = join(dir, 'store.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a database file written before the removal table opens, migrates, and records a removal', () => {
    // A file as the version before this change left it: migrations 0 to 5 only.
    const before = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).slice(0, 6);
    const client = new Database(file);
    drizzle(client).transaction((tx) => applyMigrations(tx, client, before), {
      behavior: 'immediate',
    });
    client.close();

    const store: ShimStore = createSqliteStore(file);
    store.addSuppression(DOMAIN, 'bounces', ADDRESS);
    store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 50);
    store.close();

    expect(removalRows(file)).toEqual([{ domain: DOMAIN, recipient: ADDRESS, removed_at: 50 }]);
  });

  it('removing again updates the one row for the address', () => {
    const store = createSqliteStore(file);
    store.addSuppression(DOMAIN, 'bounces', ADDRESS);
    store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 50);
    store.addSuppression(DOMAIN, 'bounces', ADDRESS);
    store.removeSuppression(DOMAIN, 'bounces', ADDRESS, 70);
    store.close();

    expect(removalRows(file)).toEqual([{ domain: DOMAIN, recipient: ADDRESS, removed_at: 70 }]);
  });

  it('removing an address that was never suppressed writes no removal row', () => {
    const store = createSqliteStore(file);
    store.removeSuppression(DOMAIN, 'bounces', 'never@example.com', 50);
    store.close();

    expect(removalRows(file)).toEqual([]);
  });

  it('a removal older than the event retention cutoff is swept with the events', () => {
    const store = createSqliteStore(file);
    store.addSuppression(DOMAIN, 'bounces', 'old@example.com');
    store.addSuppression(DOMAIN, 'bounces', 'recent@example.com');
    store.removeSuppression(DOMAIN, 'bounces', 'old@example.com', 10);
    store.removeSuppression(DOMAIN, 'bounces', 'recent@example.com', 30);
    store.pruneEvents(20);
    store.close();

    expect(removalRows(file)).toEqual([
      { domain: DOMAIN, recipient: 'recent@example.com', removed_at: 30 },
    ]);
  });
});
