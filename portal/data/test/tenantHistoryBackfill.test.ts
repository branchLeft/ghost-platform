import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrateSchema } from '../src/migrate.js';
import { readMigrations, replayMigrations } from '../provision/migrations.js';
import { TENANT_A, TENANT_B, dropDatabase, testPool } from './helpers.js';

// The backfill of migration 0022 runs against rows that exist before it. CI's
// fixture seeds after migrating, so this suite seeds a database at 0020, the
// state a live register is in, and then migrates it the rest of the way.
const DATABASE = 'portal_backfill_0020';
const LAST_BEFORE = '0020_demo_one_open_claim';
const ROLES = [
  'portal_tenant',
  'portal_prospect',
  'portal_provisioner',
  'portal_controller',
  'portal_documents_reader',
  'portal_identity_attacher',
];

let bootstrap: pg.Pool;
let pool: pg.Pool;
const rolesMade: string[] = [];
let migrationCount = 0;

beforeAll(async () => {
  bootstrap = testPool('postgres', undefined, undefined, 1);
  await dropDatabase(bootstrap, DATABASE);
  // The migrations name these group roles in their policies. Made here only if
  // absent, and dropped again after the suite.
  for (const role of ROLES) {
    const present = await bootstrap.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if (present.rowCount === 0) {
      await bootstrap.query(`CREATE ROLE "${role}" NOLOGIN`);
      rolesMade.push(role);
    }
  }
  await bootstrap.query(`CREATE DATABASE "${DATABASE}"`);
  pool = testPool(DATABASE, undefined, undefined, 2);

  const all = readMigrations();
  migrationCount = all.length;
  const cut = all.findIndex((m) => m.tag === LAST_BEFORE);
  expect(cut).toBeGreaterThan(0);

  const seed = await pool.connect();
  try {
    await seed.query('BEGIN');
    await replayMigrations(seed, all.slice(0, cut + 1));
    const [account] = (
      await seed.query(
        "INSERT INTO portal.account (identity_org_id) VALUES ('org-backfill') RETURNING account_id"
      )
    ).rows as { account_id: string }[];
    for (const tenantId of [TENANT_A, TENANT_B]) {
      await seed.query(
        "INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, account_id, kind) VALUES ($1, $2, $3, 'REAL')",
        [tenantId, `org-${tenantId.slice(0, 4)}`, account!.account_id]
      );
    }
    await seed.query('COMMIT');
  } finally {
    seed.release();
  }

  await migrateSchema(pool);
}, 60000);

afterAll(async () => {
  await pool?.end();
  if (bootstrap !== undefined) {
    await dropDatabase(bootstrap, DATABASE);
    for (const role of rolesMade) await bootstrap.query(`DROP ROLE IF EXISTS "${role}"`);
    await bootstrap.end();
  }
}, 60000);

describe('a register seeded at migration 0020 is backfilled and then erasable', () => {
  it('applies every later migration, and records the state each existing tenant held', async () => {
    const [count] = (
      await pool.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')
    ).rows as { n: number }[];
    expect(count!.n).toBe(migrationCount);

    for (const tenantId of [TENANT_A, TENANT_B]) {
      const rows = (
        await pool.query(
          'SELECT field, new_value, changed_by, values_erased FROM portal.tenant_history WHERE tenant_id = $1 ORDER BY field',
          [tenantId]
        )
      ).rows;
      expect(rows).toEqual([
        // Migration 0024 backfilled the three fields that carry a default.
        {
          field: 'backups_enabled',
          new_value: 'true',
          changed_by: 'migration',
          values_erased: false,
        },
        // Migration 0022 backfilled the federation setting.
        {
          field: 'federation_enabled',
          new_value: 'false',
          changed_by: 'migration',
          values_erased: false,
        },
        { field: 'mail_enabled', new_value: 'true', changed_by: 'migration', values_erased: false },
        {
          field: 'media_mode',
          new_value: 'gateway',
          changed_by: 'migration',
          values_erased: false,
        },
      ]);
    }
  });

  it('erases an existing tenant whose mail identity was set after the backfill', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('portal.changed_by', 'backfill-test-operator', true)");
      await client.query(
        "UPDATE portal.tenant_register SET mail_domain = 'mail.backfill-check.example', mail_dkim_selector = 'bf1' WHERE tenant_id = $1",
        [TENANT_A]
      );
      // The function erases only a tenant whose erasure has reached key_destroyed.
      await client.query(
        "INSERT INTO portal.tenant_erasure_request (tenant_id, status, key_destroyed_at) VALUES ($1, 'key_destroyed', now())",
        [TENANT_A]
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const [erased] = (
      await pool.query('SELECT portal.erase_tenant_history($1::uuid) AS n', [TENANT_A])
    ).rows as { n: number }[];
    // Every row of the tenant: the four backfilled rows and the two mail rows.
    expect(erased!.n).toBe(6);

    const text = JSON.stringify(
      (
        await pool.query(
          'SELECT field, old_value, new_value, changed_by, values_erased FROM portal.tenant_history WHERE tenant_id = $1',
          [TENANT_A]
        )
      ).rows
    );
    expect(text).not.toContain('mail.backfill-check.example');
    expect(text).not.toContain('backfill-test-operator');
  });
});
