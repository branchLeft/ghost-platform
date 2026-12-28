import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { OwnerDb } from '../src/owner/index.js';
import {
  PROVISIONING_API_LOGIN,
  PROVISIONING_API_ROLE,
  TENANT_A,
  TENANT_B,
  createFixture,
  type Fixture,
  seedApproval,
} from './helpers.js';

// The provisioning API's own login. It is a member of `portal_provisioning_api` and of nothing else:
// a read-only role with the same SELECTs and read policies as `portal_controller`, and no write. So
// the API reads what the controller reads and cannot write, and it can be told apart in the server's
// logs and cut off without touching the controller's login. The tests read what the server
// says the login holds (not the manifest). Proven by sabotage: red with one grant given straight to
// the login, or one more membership, green as shipped.

const PERMISSION_DENIED = '42501';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
  const owner = new OwnerDb(fx.owner);
  await seedApproval(owner, {
    approvalId: APPROVAL_ID,
    tenantId: TENANT_A,
    approvedAt: new Date('2026-12-04T10:00:00Z'),
    scopes: ['setup'],
  });
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** The roles the login is a member of, read from the server. */
async function memberships(client: pg.Pool | pg.PoolClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT r.rolname FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles l ON l.oid = m.member
      WHERE l.rolname = $1 ORDER BY 1`,
    [PROVISIONING_API_LOGIN]
  );
  return rows.map((r: { rolname: string }) => r.rolname);
}

/**
 * Every privilege the login holds on a table of schema `portal` in its own right, apart from the
 * role it is a member of (the login does not inherit it). Empty as shipped.
 */
async function heldByTheLogin(client: pg.Pool | pg.PoolClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT c.relname AS t, p AS priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
            unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE n.nspname = 'portal' AND c.relkind IN ('r','p')
        AND has_table_privilege($1, c.oid, p)
      ORDER BY 1, 2`,
    [PROVISIONING_API_LOGIN]
  );
  return rows.map((r: { t: string; priv: string }) => `${r.t}:${r.priv}`);
}

/** SQLSTATE of the statement run on the API's own login, as the controller role or not, or undefined when it ran. */
async function asLogin(statement: string, assumeRole = true): Promise<string | undefined> {
  const client = await fx.provisioningApi.connect();
  try {
    await client.query('BEGIN');
    if (assumeRole) await client.query(`SET LOCAL ROLE ${PROVISIONING_API_ROLE}`);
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

describe('what the provisioning API login is, read from the server', () => {
  it('is a member of portal_provisioning_api and of no other role', async () => {
    expect(await memberships(fx.admin)).toEqual([PROVISIONING_API_ROLE]);
  });

  it('holds no privilege of its own on any portal table', async () => {
    expect(await heldByTheLogin(fx.admin)).toEqual([]);
  });

  it.each([
    ['one more role', 'GRANT portal_owner TO'],
    ['the provisioner role', 'GRANT portal_provisioner TO'],
    ['the controller role, which writes the marks', 'GRANT portal_controller TO'],
  ])('SABOTAGE: with %s given it is red; as shipped it is green', async (_label, grant) => {
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`${grant} "${PROVISIONING_API_LOGIN}"`);
      const sabotaged = await memberships(client);
      await client.query('ROLLBACK');
      expect(sabotaged).not.toEqual([PROVISIONING_API_ROLE]);
    } finally {
      client.release();
    }
    expect(await memberships(fx.admin)).toEqual([PROVISIONING_API_ROLE]);
  });

  it.each([
    ['INSERT on the approvals', 'GRANT INSERT ON portal.approval TO'],
    ['UPDATE on the register', 'GRANT UPDATE ON portal.tenant_register TO'],
    ['SELECT on the accounts', 'GRANT SELECT ON portal.account TO'],
  ])(
    'SABOTAGE: with %s given to the login itself it is red; as shipped it is green',
    async (_label, grant) => {
      const client = await fx.admin.connect();
      try {
        await client.query('BEGIN');
        await client.query(`${grant} "${PROVISIONING_API_LOGIN}"`);
        const sabotaged = await heldByTheLogin(client);
        await client.query('ROLLBACK');
        expect(sabotaged).not.toEqual([]);
      } finally {
        client.release();
      }
      expect(await heldByTheLogin(fx.admin)).toEqual([]);
    }
  );
});

describe('the provisioning API login reads what the register source takes, and writes nothing', () => {
  it('reads every tenant’s kind and whether it is placed, as the read-only role', async () => {
    const client = await fx.provisioningApi.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${PROVISIONING_API_ROLE}`);
      const { rows } = await client.query(
        'SELECT tenant_id, kind, host, slot FROM portal.tenant_register ORDER BY tenant_id'
      );
      expect(rows.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([TENANT_A, TENANT_B]);
      const approvals = await client.query('SELECT approval_id FROM portal.approval');
      expect(approvals.rows).toEqual([{ approval_id: APPROVAL_ID }]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('reads nothing before it assumes the role it is a member of', async () => {
    expect(await asLogin('SELECT tenant_id FROM portal.tenant_register', false)).toBe(
      PERMISSION_DENIED
    );
  });

  it.each([
    [
      'inserting a tenant',
      `INSERT INTO portal.tenant_register (tenant_id) VALUES (gen_random_uuid())`,
    ],
    ['changing a tenant’s tier', `UPDATE portal.tenant_register SET tier = 'ESSENTIAL'`],
    ['deleting a tenant', 'DELETE FROM portal.tenant_register'],
    ['updating an approval', `UPDATE portal.approval SET scopes = '{setup}'`],
    ['deleting an approval', 'DELETE FROM portal.approval'],
    ['truncating the approvals', 'TRUNCATE portal.approval'],
    ['deleting a connected domain', 'DELETE FROM portal.connected_domain'],
    ['reading the accounts', 'SELECT * FROM portal.account'],
    ['reading every column of the register', 'SELECT * FROM portal.tenant_register'],
    [
      'inserting a controller mark',
      `INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_withdrawn', 'somebody-elses-name')`,
    ],
  ])('is refused %s', async (_label, statement) => {
    expect(await asLogin(statement)).toBe(PERMISSION_DENIED);
  });

  it('is refused the controller mark insert as the login itself, without assuming the role', async () => {
    expect(
      await asLogin(
        `INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_withdrawn', 'somebody-elses-name')`,
        false
      )
    ).toBe(PERMISSION_DENIED);
  });

  it('the controller login can make that same insert as portal_controller, so the refusal above is the grant and not the row', async () => {
    const client = await fx.controller.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_controller');
      await client.query(
        `INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_withdrawn', 'somebody-elses-name')`
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('cannot assume another portal role', async () => {
    for (const role of [
      'portal_controller',
      'portal_tenant',
      'portal_owner',
      'portal_provisioner',
      'portal_prospect',
      'portal_documents_reader',
      'portal_account_maker',
    ]) {
      const client = await fx.provisioningApi.connect();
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
  });
});
