import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createFixture, type Fixture } from './helpers.js';

// The account maker's database role: it reads the stranger's account requests and
// deletes them once they are handled, and holds nothing else. The grant test below
// reads what the server says the role holds (not the manifest), so it is a second
// witness to the closed-world check, and is proven by sabotage: red with one extra
// grant, green without.

const ROLE = 'portal_account_maker';
const PERMISSION_DENIED = '42501';

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** SQLSTATE of the statement run as the account maker's login, or undefined when it ran. */
async function asMaker(statement: string): Promise<string | undefined> {
  const client = await fx.accountMaker.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${ROLE}`);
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
        AND has_table_privilege('${ROLE}', c.oid, p)`
  );
  const columns = await client.query(
    `SELECT c.relname AS t, a.attname AS col, p AS priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped,
            unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
      WHERE n.nspname = 'portal' AND c.relkind IN ('r','p')
        AND NOT has_table_privilege('${ROLE}', c.oid, p)
        AND has_column_privilege('${ROLE}', c.oid, a.attnum, p)`
  );
  return [
    ...tables.rows.map((r: { t: string; priv: string }) => `${r.t}:${r.priv}`),
    ...columns.rows.map(
      (r: { t: string; col: string; priv: string }) => `${r.t}.${r.col}:${r.priv}`
    ),
  ].sort();
}

/** Written out here on purpose, apart from the manifest. */
const EXPECTED_HELD = ['account_request:DELETE', 'account_request:SELECT'].sort();

describe('what the account maker role holds, read from the server', () => {
  it('is SELECT and DELETE on the account requests, and nothing else', async () => {
    expect(await held(fx.admin)).toEqual(EXPECTED_HELD);
  });

  // The sabotage proof. The same check runs twice, the first with one extra
  // grant in a transaction that is rolled back: red with each grant below given
  // to the role, green as shipped.
  it.each([
    [
      'INSERT on the account requests',
      'GRANT INSERT ON portal.account_request TO portal_account_maker',
    ],
    [
      'UPDATE on the account requests',
      'GRANT UPDATE ON portal.account_request TO portal_account_maker',
    ],
    ['SELECT on the demo requests', 'GRANT SELECT ON portal.demo_request TO portal_account_maker'],
    ['SELECT on the accounts', 'GRANT SELECT ON portal.account TO portal_account_maker'],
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

describe('the account maker role reads and deletes requests, and only those', () => {
  it('reads a waiting request and deletes it, and the delete is the only change', async () => {
    await fx.admin.query(
      `INSERT INTO portal.account_request (address, given_name, family_name)
       VALUES ('ada@example.invalid', 'Ada', 'Lovelace')`
    );
    const client = await fx.accountMaker.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${ROLE}`);
      const seen = await client.query('SELECT address FROM portal.account_request');
      expect(seen.rows).toEqual([{ address: 'ada@example.invalid' }]);
      const removed = await client.query(
        "DELETE FROM portal.account_request WHERE address = 'ada@example.invalid'"
      );
      expect(removed.rowCount).toBe(1);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const left = await fx.admin.query('SELECT count(*)::int AS n FROM portal.account_request');
    expect(left.rows[0]).toEqual({ n: 0 });
  });

  it.each([
    ['the register', 'SELECT * FROM portal.tenant_register'],
    ['the accounts', 'SELECT * FROM portal.account'],
    ['the demo requests', 'SELECT * FROM portal.demo_request'],
    ['the document versions', 'SELECT * FROM portal.document_version'],
    ['the document acceptances', 'SELECT * FROM portal.document_acceptance'],
  ])('is refused reading %s', async (_label, statement) => {
    expect(await asMaker(statement)).toBe(PERMISSION_DENIED);
  });

  it.each([
    [
      'inserting an account request',
      `INSERT INTO portal.account_request (address, given_name, family_name)
       VALUES ('probe@example.invalid', 'Probe', 'Probe')`,
    ],
    ['updating an account request', `UPDATE portal.account_request SET given_name = 'Probe'`],
    ['truncating the account requests', 'TRUNCATE portal.account_request'],
  ])('is refused %s', async (_label, statement) => {
    expect(await asMaker(statement)).toBe(PERMISSION_DENIED);
  });

  it('cannot assume another portal role, and no other login can assume its role', async () => {
    for (const role of [
      'portal_tenant',
      'portal_owner',
      'portal_provisioner',
      'portal_prospect',
      'portal_controller',
      'portal_documents_reader',
      'portal_provisioning_api',
    ]) {
      const client = await fx.accountMaker.connect();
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
    for (const pool of [
      fx.tenant,
      fx.owner,
      fx.provisioner,
      fx.prospect,
      fx.controller,
      fx.documentsReader,
      fx.provisioningApi,
    ]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query(`SET LOCAL ROLE ${ROLE}`)).rejects.toMatchObject({
          code: PERMISSION_DENIED,
        });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
  });
});
