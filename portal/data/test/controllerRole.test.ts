import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { OwnerDb } from '../src/owner/index.js';
import { TENANT_A, TENANT_B, createFixture, type Fixture, seedApproval } from './helpers.js';

// The provisioning controller's database role: it reads the register columns
// its plan takes, the connected domains' names and the owner's approvals, and
// holds nothing else. The grant test below reads what the server says the role
// holds (not the manifest), so it is a second witness to the closed-world
// check, and is proven by sabotage: red with one extra grant, green without.

const PERMISSION_DENIED = '42501';
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  await owner.setProvisioningFacts(
    TENANT_A,
    { appHostPort: 3101, appHostUid: 20003, stateFolder: 'Kq3vTt9sZpX1', mediaMode: 's3' },
    'rob'
  );
  await seedApproval(owner, {
    approvalId: APPROVAL_ID,
    tenantId: TENANT_A,
    approvedAt: new Date('2026-12-04T10:00:00Z'),
    scopes: ['setup', 'web-address', 'first-deploy'],
  });
  await fx.admin.query(
    `UPDATE portal.tenant_register SET tenant_name = 'tenant-a' WHERE tenant_id = $1`,
    [TENANT_A]
  );
  await fx.admin.query(
    `INSERT INTO portal.connected_domain (fqdn, tenant_id, connected_at) VALUES ('blog.example.org', $1, now())`,
    [TENANT_A]
  );
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** SQLSTATE of the statement run as the controller role on the controller's own login, or undefined when it ran. */
async function asController(statement: string): Promise<string | undefined> {
  const client = await fx.controller.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE portal_controller');
    try {
      await client.query(statement);
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** The register columns the controller's plan takes, written out here on purpose, apart from the manifest. */
const PLAN_COLUMNS = [
  'tenant_id',
  'kind',
  'tier',
  'limit_storage_mb',
  'limit_monthly_mail',
  'limit_memory_mb',
  'mail_domain',
  'mail_dkim_selector',
  'ring',
  'host',
  'slot',
  // The tenant's slug, which the controller renders from.
  'tenant_name',
  'app_host_port',
  'app_host_uid',
  'state_folder',
  'media_folder',
  'media_bucket',
  'image_digest',
  'mail_enabled',
  'backups_enabled',
  'media_mode',
  // The promotion the tenant came from (migration 0032).
  'promotion_id',
  // The demo it came from, which the approval signs (migration 0032).
  'demo_id',
  // The customer's words for their site, which title it (migration 0033).
  'publication_name',
  'tagline',
];

/**
 * Every privilege the role holds on any table or column of schema `portal`, as
 * `table.column:PRIVILEGE` (a table-level privilege as `table:PRIVILEGE`), read
 * from the server. A table-level SELECT shows once and not once per column.
 */
async function held(client: pg.Pool | pg.PoolClient): Promise<string[]> {
  const tables = await client.query(
    `SELECT c.relname AS t, p AS priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
            unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE n.nspname = 'portal' AND c.relkind IN ('r','p')
        AND has_table_privilege('portal_controller', c.oid, p)`
  );
  const columns = await client.query(
    `SELECT c.relname AS t, a.attname AS col, p AS priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped,
            unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
      WHERE n.nspname = 'portal' AND c.relkind IN ('r','p')
        AND NOT has_table_privilege('portal_controller', c.oid, p)
        AND has_column_privilege('portal_controller', c.oid, a.attnum, p)`
  );
  return [
    ...tables.rows.map((r: { t: string; priv: string }) => `${r.t}:${r.priv}`),
    ...columns.rows.map(
      (r: { t: string; col: string; priv: string }) => `${r.t}.${r.col}:${r.priv}`
    ),
  ].sort();
}

// Added with the controller's facts (migration 0032): the approved facts of a move, its
// own marks (read three columns, insert six), the promotion column of the register, the
// demo's slot and name by demo id. Nothing else.
const EXPECTED_HELD = [
  'approval:SELECT',
  'move_approval.approval_id:SELECT',
  'move_approval.request_id:SELECT',
  'move_approval.demo_id:SELECT',
  'move_approval.consent_id:SELECT',
  'move_approval.consent_recorded_at:SELECT',
  'move_approval.consent_wording_version:SELECT',
  'move_approval.approved_at:SELECT',
  'move_approval.expires_at:SELECT',
  'move_approval.signature:SELECT',
  'move_approval.state:SELECT',
  'controller_fact.kind:SELECT',
  'controller_fact.request_id:SELECT',
  'controller_fact.approval_id:SELECT',
  'controller_fact.kind:INSERT',
  'controller_fact.request_id:INSERT',
  'controller_fact.approval_id:INSERT',
  'controller_fact.step:INSERT',
  'controller_fact.reason:INSERT',
  'controller_fact.hostname:INSERT',
  'demo_slot_binding.demo_id:SELECT',
  'demo_slot_binding.slot:SELECT',
  'hostname_register.demo_id:SELECT',
  'hostname_register.label:SELECT',
  'connected_domain.fqdn:SELECT',
  'connected_domain.tenant_id:SELECT',
  ...PLAN_COLUMNS.map((c) => `tenant_register.${c}:SELECT`),
].sort();

describe('what the controller role holds, read from the server', () => {
  it('is SELECT on the approvals, two columns of the connected domains and the columns of its plan, and nothing else', async () => {
    expect(await held(fx.admin)).toEqual(EXPECTED_HELD);
  });

  // The sabotage proof. The same check runs twice, the first with one extra
  // grant in a transaction that is rolled back: red with UPDATE on the approvals
  // (or a column outside its plan) given to the role, green as shipped.
  it.each([
    ['UPDATE on the approvals', 'GRANT UPDATE ON portal.approval TO portal_controller'],
    [
      'SELECT on the identity-provider organisation column',
      'GRANT SELECT (zitadel_org_id) ON portal.tenant_register TO portal_controller',
    ],
    ['SELECT on the accounts', 'GRANT SELECT ON portal.account TO portal_controller'],
    [
      'SELECT on every column of the register',
      'GRANT SELECT ON portal.tenant_register TO portal_controller',
    ],
  ])('SABOTAGE: with %s given it is red; as shipped it is green', async (_label, grant) => {
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(grant);
      const sabotaged = await held(client);
      await client.query('ROLLBACK');
      expect(sabotaged).not.toEqual(EXPECTED_HELD);
    } finally {
      client.release();
    }
    expect(await held(fx.admin)).toEqual(EXPECTED_HELD);
  });
});

describe('the controller role reads, and only what its plan takes', () => {
  it('reads every tenant’s plan columns, not only one', async () => {
    const client = await fx.controller.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_controller');
      const { rows } = await client.query(
        `SELECT ${PLAN_COLUMNS.join(', ')} FROM portal.tenant_register ORDER BY tenant_id`
      );
      expect(rows.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([TENANT_A, TENANT_B]);
      expect(rows[0]).toMatchObject({
        app_host_port: 3101,
        media_mode: 's3',
        mail_enabled: true,
        tenant_name: 'tenant-a',
      });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('reads the owner’s approvals and the names that serve a tenant', async () => {
    const client = await fx.controller.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_controller');
      const approvals = await client.query(
        'SELECT approval_id, tenant_id, approved_at, scopes FROM portal.approval'
      );
      expect(approvals.rows).toHaveLength(1);
      expect(approvals.rows[0]).toMatchObject({
        approval_id: APPROVAL_ID,
        tenant_id: TENANT_A,
        scopes: ['setup', 'web-address', 'first-deploy'],
      });
      const domains = await client.query('SELECT fqdn, tenant_id FROM portal.connected_domain');
      expect(domains.rows).toEqual([{ fqdn: 'blog.example.org', tenant_id: TENANT_A }]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it.each([
    ['every column of the register (SELECT *)', 'SELECT * FROM portal.tenant_register'],
    ['the identity-provider organisation', 'SELECT zitadel_org_id FROM portal.tenant_register'],
    ['the account', 'SELECT account_id FROM portal.tenant_register'],
    ['the federation switch', 'SELECT federation_enabled FROM portal.tenant_register'],
    ['when a domain was connected', 'SELECT connected_at FROM portal.connected_domain'],
    ['the accounts', 'SELECT * FROM portal.account'],
    ['the history', 'SELECT * FROM portal.tenant_history'],
    ['billing', 'SELECT * FROM portal.tenant_billing'],
    ['the demo requests', 'SELECT * FROM portal.demo_request'],
  ])('is refused %s', async (_label, statement) => {
    expect(await asController(statement)).toBe(PERMISSION_DENIED);
  });

  it.each([
    [
      'inserting a tenant',
      `INSERT INTO portal.tenant_register (tenant_id) VALUES (gen_random_uuid())`,
    ],
    ['changing a tenant’s tier', `UPDATE portal.tenant_register SET tier = 'ESSENTIAL'`],
    ['changing an image digest', `UPDATE portal.tenant_register SET image_digest = NULL`],
    ['deleting a tenant', 'DELETE FROM portal.tenant_register'],
    [
      'inserting an approval',
      `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES (gen_random_uuid(), '${TENANT_A}', now(), '{setup}')`,
    ],
    ['updating an approval', `UPDATE portal.approval SET scopes = '{setup}'`],
    ['deleting an approval', 'DELETE FROM portal.approval'],
    ['truncating the approvals', 'TRUNCATE portal.approval'],
    ['deleting a connected domain', 'DELETE FROM portal.connected_domain'],
  ])('is refused %s', async (_label, statement) => {
    expect(await asController(statement)).toBe(PERMISSION_DENIED);
  });

  it('cannot assume another portal role, and no other login can assume its role', async () => {
    for (const role of ['portal_tenant', 'portal_owner', 'portal_provisioner', 'portal_prospect']) {
      const client = await fx.controller.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query(`SET LOCAL ROLE ${role}`)).rejects.toMatchObject({
          code: PERMISSION_DENIED,
        });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
    for (const pool of [fx.tenant, fx.owner, fx.provisioner, fx.prospect]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query('SET LOCAL ROLE portal_controller')).rejects.toMatchObject({
          code: PERMISSION_DENIED,
        });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
  });
});
