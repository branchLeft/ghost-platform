import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { OwnerDb } from '../src/owner/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import { TENANT_A, TENANT_B, createFixture, type Fixture } from './helpers.js';

// The provisioning documents gate's database role: it reads the published
// document versions and, on the acceptances, the three columns that say which
// version each tenant accepted, and holds nothing else. The grant test below
// reads what the server says the role holds (not the manifest), so it is a
// second witness to the closed-world check, and is proven by sabotage: red with
// one extra grant, green without.

const PERMISSION_DENIED = '42501';

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
  const owner = new OwnerDb(fx.owner);
  const tenant = new TenantDb(fx.tenant);
  for (const kind of ['terms', 'usage'] as const) {
    await owner.publishDocument({
      kind,
      title: `${kind.toUpperCase()}_TITLE`,
      body: `${kind.toUpperCase()}_BODY`,
      effectiveAt: new Date(Date.now() - 86_400_000),
    });
  }
  await tenant.acceptDocument(
    bindTenant(TENANT_A),
    { kind: 'terms', version: 1, acceptedBy: 'SUBJECT_A' },
    new Date()
  );
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** SQLSTATE of the statement run as the documents reader on its own login, or undefined when it ran. */
async function asReader(statement: string): Promise<string | undefined> {
  const client = await fx.documentsReader.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE portal_documents_reader');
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
        AND has_table_privilege('portal_documents_reader', c.oid, p)`
  );
  const columns = await client.query(
    `SELECT c.relname AS t, a.attname AS col, p AS priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped,
            unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
      WHERE n.nspname = 'portal' AND c.relkind IN ('r','p')
        AND NOT has_table_privilege('portal_documents_reader', c.oid, p)
        AND has_column_privilege('portal_documents_reader', c.oid, a.attnum, p)`
  );
  return [
    ...tables.rows.map((r: { t: string; priv: string }) => `${r.t}:${r.priv}`),
    ...columns.rows.map(
      (r: { t: string; col: string; priv: string }) => `${r.t}.${r.col}:${r.priv}`
    ),
  ].sort();
}

/** Written out here on purpose, apart from the manifest. */
const EXPECTED_HELD = [
  'document_version:SELECT',
  'document_acceptance.tenant_id:SELECT',
  'document_acceptance.kind:SELECT',
  'document_acceptance.version:SELECT',
].sort();

describe('what the documents reader role holds, read from the server', () => {
  it('is SELECT on the document versions and three columns of the acceptances, and nothing else', async () => {
    expect(await held(fx.admin)).toEqual(EXPECTED_HELD);
  });

  // The sabotage proof. The same check runs twice, the first with one extra
  // grant in a transaction that is rolled back: red with each grant below given
  // to the role, green as shipped.
  it.each([
    [
      'INSERT on the document versions',
      'GRANT INSERT ON portal.document_version TO portal_documents_reader',
    ],
    [
      'SELECT on who accepted (the acceptances’ accepted_by column)',
      'GRANT SELECT (accepted_by) ON portal.document_acceptance TO portal_documents_reader',
    ],
    [
      'SELECT on every column of the acceptances',
      'GRANT SELECT ON portal.document_acceptance TO portal_documents_reader',
    ],
    [
      'UPDATE on the acceptances',
      'GRANT UPDATE ON portal.document_acceptance TO portal_documents_reader',
    ],
    ['SELECT on the register', 'GRANT SELECT ON portal.tenant_register TO portal_documents_reader'],
    ['SELECT on the accounts', 'GRANT SELECT ON portal.account TO portal_documents_reader'],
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

describe('the documents reader role reads, and only what the gate takes', () => {
  it('reads the versions published and every tenant’s accepted versions, not only one', async () => {
    const client = await fx.documentsReader.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_documents_reader');
      const versions = await client.query(
        'SELECT kind, version FROM portal.document_version ORDER BY kind'
      );
      expect(versions.rows).toEqual([
        { kind: 'terms', version: 1 },
        { kind: 'usage', version: 1 },
      ]);
      const accepted = await client.query(
        'SELECT tenant_id, kind, version FROM portal.document_acceptance'
      );
      expect(accepted.rows).toEqual([{ tenant_id: TENANT_A, kind: 'terms', version: 1 }]);
      // No tenant is bound, yet the reader sees tenant A's row: its own policy lets it, not a binding.
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('sees no row of the acceptances without the policy that names it', async () => {
    // The columns are granted, so only the row policy lets the reader see a row:
    // dropped (in a transaction rolled back), the same read is empty.
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('DROP POLICY documents_reader_read ON portal.document_acceptance');
      await client.query('SET LOCAL ROLE portal_documents_reader');
      const { rows } = await client.query('SELECT tenant_id FROM portal.document_acceptance');
      await client.query('ROLLBACK');
      expect(rows).toEqual([]);
    } finally {
      client.release();
    }
  });

  it.each([
    ['who accepted', 'SELECT accepted_by FROM portal.document_acceptance'],
    ['when it was accepted', 'SELECT accepted_at FROM portal.document_acceptance'],
    ['every column of the acceptances (SELECT *)', 'SELECT * FROM portal.document_acceptance'],
    ['the register', 'SELECT * FROM portal.tenant_register'],
    ['one column of the register', 'SELECT tenant_id FROM portal.tenant_register'],
    ['the accounts', 'SELECT * FROM portal.account'],
    ['the approvals', 'SELECT * FROM portal.approval'],
    ['the history', 'SELECT * FROM portal.tenant_history'],
    ['billing', 'SELECT * FROM portal.tenant_billing'],
    ['the demo requests', 'SELECT * FROM portal.demo_request'],
    ['the connected domains', 'SELECT * FROM portal.connected_domain'],
  ])('is refused %s', async (_label, statement) => {
    expect(await asReader(statement)).toBe(PERMISSION_DENIED);
  });

  it.each([
    [
      'publishing a document',
      `INSERT INTO portal.document_version (kind, version, title, body, effective_at) VALUES ('terms', 2, 'T', 'B', now())`,
    ],
    ['changing a document', `UPDATE portal.document_version SET title = 'T'`],
    ['deleting a document', 'DELETE FROM portal.document_version'],
    [
      'recording an acceptance',
      `INSERT INTO portal.document_acceptance (tenant_id, kind, version, accepted_by, accepted_at) VALUES ('${TENANT_B}', 'terms', 1, 'X', now())`,
    ],
    ['changing an acceptance', `UPDATE portal.document_acceptance SET kind = 'usage'`],
    ['deleting an acceptance', 'DELETE FROM portal.document_acceptance'],
    ['truncating the acceptances', 'TRUNCATE portal.document_acceptance'],
    [
      'inserting a tenant',
      `INSERT INTO portal.tenant_register (tenant_id) VALUES (gen_random_uuid())`,
    ],
  ])('is refused %s', async (_label, statement) => {
    expect(await asReader(statement)).toBe(PERMISSION_DENIED);
  });

  it('cannot assume another portal role, and no other login can assume its role', async () => {
    for (const role of [
      'portal_tenant',
      'portal_owner',
      'portal_provisioner',
      'portal_prospect',
      'portal_controller',
      'portal_account_maker',
    ]) {
      const client = await fx.documentsReader.connect();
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
      fx.accountMaker,
    ]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query('SET LOCAL ROLE portal_documents_reader')).rejects.toMatchObject({
          code: PERMISSION_DENIED,
        });
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    }
  });
});
