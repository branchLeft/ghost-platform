import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantRegister } from '../src/schema.js';
import { TENANT_A, TENANT_B, createFixture, newAccount, type Fixture } from './helpers.js';

// Migration 0031 runs twice without harm, and over a database that holds today's kind of
// data: tenants, a demo's binding, and none of the new tables or the new column yet.

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 300000);

afterAll(async () => {
  await fx.close();
});

const migration = fileURLToPath(new URL('../drizzle/0031_controller_fact.sql', import.meta.url));
const statements = readFileSync(migration, 'utf8')
  .split('--> statement-breakpoint')
  .map((part) => part.trim())
  .filter((part) => part.length > 0);

async function apply(): Promise<void> {
  for (const statement of statements) await fx.admin.query(statement);
}

/** Every column privilege of the four logins' roles on the tables the migration touches, as the server says. */
async function grantsSnapshot(): Promise<string[]> {
  const { rows } = await fx.admin.query(
    `SELECT grantee || ' ' || table_name || '.' || column_name || ':' || privilege_type AS g
       FROM information_schema.column_privileges
      WHERE table_schema = 'portal'
        AND table_name IN ('move_approval', 'controller_fact', 'tenant_register', 'demo_slot_binding', 'hostname_register')
        AND grantee IN ('portal_owner', 'portal_controller', 'portal_provisioner', 'portal_tenant', 'portal_prospect')
      ORDER BY 1`
  );
  return rows.map((row) => String(row['g']));
}

describe('migration 0031', () => {
  it('run again changes nothing: the same grants, the same rows', async () => {
    const before = await grantsSnapshot();
    const tenants = await fx.admin.query('SELECT count(*)::int AS n FROM portal.tenant_register');
    await apply();
    await apply();
    expect(await grantsSnapshot()).toEqual(before);
    expect(
      (await fx.admin.query('SELECT count(*)::int AS n FROM portal.tenant_register')).rows
    ).toEqual(tenants.rows);
  });

  it("applies over a database holding today's data, and leaves every old row as it was", async () => {
    const extra = randomUUID();
    await fx.adminDb
      .insert(tenantRegister)
      .values({
        tenantId: extra,
        zitadelOrgId: `org-${extra}`,
        kind: 'REAL',
        accountId: await newAccount(fx.adminDb, `org-${extra}`),
      });
    // Today's database: the two new tables and the new column are not there.
    await fx.admin.query('DROP TABLE portal.controller_fact, portal.move_approval CASCADE');
    for (const name of [
      'controller_fact_insert_guard',
      'controller_fact_frozen',
      'move_approval_guard',
    ]) {
      await fx.admin.query(`DROP FUNCTION IF EXISTS portal.${name}() CASCADE`);
    }
    await fx.admin.query(
      'DROP FUNCTION IF EXISTS portal.tenant_register_promotion_guard() CASCADE'
    );
    await fx.admin.query('DROP FUNCTION IF EXISTS portal.tenant_register_demo_link() CASCADE');
    await fx.admin.query(
      'ALTER TABLE portal.tenant_register DROP COLUMN promotion_id, DROP COLUMN demo_id'
    );
    const before = await fx.admin.query(
      'SELECT tenant_id, kind, zitadel_org_id FROM portal.tenant_register ORDER BY tenant_id'
    );
    expect(before.rows.length).toBeGreaterThanOrEqual(3);

    await apply();

    const after = await fx.admin.query(
      'SELECT tenant_id, kind, zitadel_org_id FROM portal.tenant_register ORDER BY tenant_id'
    );
    expect(after.rows).toEqual(before.rows);
    const promotions = await fx.admin.query(
      'SELECT count(*)::int AS n FROM portal.tenant_register WHERE promotion_id IS NOT NULL'
    );
    expect(promotions.rows).toEqual([{ n: 0 }]);
    // Both seeded tenants of the fixture are still there, and the owner can approve for one.
    expect(after.rows.map((row) => row['tenant_id'])).toEqual(
      expect.arrayContaining([TENANT_A, TENANT_B])
    );
    // The tenant came from a demo; an approval names that demo and no other.
    const demo = randomUUID();
    await fx.admin.query(
      `INSERT INTO portal.demo_request (demo_id, verified_subject, verified_address, publication_name, new_to_ghost, outlet_type, consent_wording, explainer_wording)
       VALUES ($1::uuid, $1::text, $1::text || '@example.invalid', 'PUBLICATION_NAME', false, 'outlet-type', 'CONSENT_CONTACT_WORDING', 'SIGN_IN_LIMITATION_EXPLAINER')`,
      [demo]
    );
    await fx.admin.query('UPDATE portal.tenant_register SET demo_id = $1 WHERE tenant_id = $2', [
      demo,
      extra,
    ]);
    const client = await fx.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_owner');
      await client.query(
        `INSERT INTO portal.move_approval
           (approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at, consent_wording_version, approved_at, expires_at, state)
         VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, gen_random_uuid(), '2026-12-21T09:00:00Z', 'w', '2026-12-21T10:00:00Z', '2026-12-22T10:00:00Z', 'live')`,
        [extra, demo]
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
