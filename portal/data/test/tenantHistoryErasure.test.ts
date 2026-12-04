import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { OwnerDb } from '../src/owner/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import * as schema from '../src/schema.js';
import { TENANT_A, TENANT_B, createFixture, rootMessage, type Fixture } from './helpers.js';

const OPERATOR = 'erasure-test-operator';
const DOMAIN = 'mail.erasure-check.example';
const HOST = 'erasure-host-a';
const OTHER_DOMAIN = 'mail.other-erasure.example';

let fixture: Fixture;
let owner: OwnerDb;
let tenant: TenantDb;

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  tenant = new TenantDb(fixture.tenant);
});

afterAll(async () => {
  await fixture.close();
});

/** Every history row a tenant has, read as the database's owner, oldest first. */
const stored = async (tenantId: string) =>
  fixture.adminDb
    .select()
    .from(schema.tenantHistory)
    .where(eq(schema.tenantHistory.tenantId, tenantId))
    .orderBy(asc(schema.tenantHistory.changedAt), asc(schema.tenantHistory.historyId));

describe('the key-destroyed record erases the identifying history in the same transaction', () => {
  it('seeds tenant A with identifying history and a request to erase', async () => {
    await owner.setTier(TENANT_A, 'ESSENTIAL', OPERATOR);
    await owner.setMailIdentity(TENANT_A, { domain: DOMAIN, dkimSelector: 'erasure1' }, OPERATOR);
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: HOST, slot: 1 }, OPERATOR);
    const rows = await stored(TENANT_A);
    expect(rows.some((r) => r.field === 'mail_domain' && r.newValue === DOMAIN)).toBe(true);
    expect(rows.some((r) => r.field === 'host' && r.newValue === HOST)).toBe(true);
    expect(await tenant.requestOwnErasure(bindTenant(TENANT_A))).toBe(true);
  });

  it('nulls the identifying values and keeps every row as the audit trail', async () => {
    const before = await stored(TENANT_A);
    expect(await owner.recordKeyDestroyed(TENANT_A)).toBe(true);
    const after = await stored(TENANT_A);

    expect(after.map((r) => r.historyId)).toEqual(before.map((r) => r.historyId));
    for (const row of after) {
      expect(row.changedBy).toBeNull();
      expect(row.changedByLogin).not.toBe('');
      if (row.field === 'mail_domain' || row.field === 'host') {
        expect(row.oldValue).toBeNull();
        expect(row.newValue).toBeNull();
        expect(row.valuesErased).toBe(true);
      } else {
        expect(row.valuesErased).toBe(false);
      }
    }
    // A field the exception does not name keeps its value.
    expect(after.find((r) => r.field === 'tier')?.newValue).toBe('ESSENTIAL');
  });

  it('leaves no tenant-identifying value in any row', async () => {
    const text = JSON.stringify(await stored(TENANT_A));
    expect(text).not.toContain(DOMAIN);
    expect(text).not.toContain(HOST);
    expect(text).not.toContain(OPERATOR);
  });

  it('changes nothing when the record is asked for again', async () => {
    const before = JSON.stringify(await stored(TENANT_A));
    expect(await owner.recordKeyDestroyed(TENANT_A)).toBe(false);
    expect(JSON.stringify(await stored(TENANT_A))).toBe(before);
  });

  it('erases nothing for a tenant that never asked', async () => {
    await owner.setMailIdentity(
      TENANT_B,
      { domain: OTHER_DOMAIN, dkimSelector: 'other1' },
      OPERATOR
    );
    const before = JSON.stringify(await stored(TENANT_B));
    expect(await owner.recordKeyDestroyed(TENANT_B)).toBe(false);
    expect(JSON.stringify(await stored(TENANT_B))).toBe(before);
    expect(JSON.stringify(await stored(TENANT_B))).toContain(OTHER_DOMAIN);
  });
});

/**
 * The message a statement is refused with, run as `role` inside a transaction
 * that is rolled back. Fails the test if the statement is not refused.
 */
async function refusedAs(pool: pg.Pool, role: string, statement: string, params: unknown[] = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE "${role}"`);
    await client.query(statement, params);
    return 'the statement was not refused';
  } catch (error) {
    return rootMessage(error);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

describe('the exception is narrow: every other update and delete is still refused', () => {
  it('the tenant role cannot call the erasure function', async () => {
    expect(
      await refusedAs(
        fixture.tenant,
        'portal_tenant',
        'SELECT portal.erase_tenant_history($1::uuid)',
        [TENANT_B]
      )
    ).toMatch(/permission denied for function erase_tenant_history/);
  });

  // TENANT_B never asked; a tenant whose request is only `requested` has not
  // reached key_destroyed either. Neither may be erased by a direct call.
  it('the owner role cannot erase a tenant that never asked', async () => {
    expect(
      await refusedAs(
        fixture.owner,
        'portal_owner',
        'SELECT portal.erase_tenant_history($1::uuid)',
        [TENANT_B]
      )
    ).toMatch(/erasure has not reached key_destroyed/);
    expect(JSON.stringify(await stored(TENANT_B))).toContain(OTHER_DOMAIN);
  });

  it('the owner role cannot erase a tenant whose request has not reached key_destroyed', async () => {
    // Seeded as the database's owner, then called as the owner role, all rolled back.
    const client = await fixture.admin.connect();
    let message = 'the call was not refused';
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
        TENANT_B,
      ]);
      await client.query('SET LOCAL ROLE "portal_owner"');
      await client.query('SELECT portal.erase_tenant_history($1::uuid)', [TENANT_B]);
    } catch (error) {
      message = rootMessage(error);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(message).toMatch(/erasure has not reached key_destroyed/);
  });

  it.each([
    [
      'update the identifying values',
      "UPDATE portal.tenant_history SET new_value = 'x' WHERE field = 'mail_domain'",
    ],
    ['clear changed_by', 'UPDATE portal.tenant_history SET changed_by = NULL'],
    ['clear the erased flag', 'UPDATE portal.tenant_history SET values_erased = false'],
    ['delete a row', 'DELETE FROM portal.tenant_history'],
  ])('the owner role is refused when it tries to %s', async (_label, statement) => {
    expect(await refusedAs(fixture.owner, 'portal_owner', statement)).toMatch(
      /permission denied for table tenant_history/
    );
  });
});
