import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_APPROVAL_SCOPES,
  ApprovalConflictError,
  InvalidApprovalError,
  ONBOARDING_APPROVAL_SCOPES,
  parseApproval,
} from '../src/approvals.js';
import { OwnerDb } from '../src/owner/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import {
  TENANT_A,
  TENANT_B,
  createFixture,
  rejection,
  rootMessage,
  type Fixture,
} from './helpers.js';

// The owner's approvals: one writer (the owner role, from the provisioning
// API's reply), append-only, readable by the controller. The append-only
// property is proven by sabotage below: with the trigger dropped and UPDATE and
// DELETE granted, a recorded approval can be changed and taken back (red); as
// shipped, neither can, from any login (green).

const OWNER_LOGIN = 'portal_test_owner_login';
const A1 = '55555555-5555-4555-8555-555555555555';
const A2 = '66666666-6666-4666-8666-666666666666';
const D1 = '77777777-7777-4777-8777-777777777777';
const ONBOARDING = ['setup', 'web-address', 'first-deploy'];
const PERMISSION_DENIED = '42501';
const RESTRICT_VIOLATION = '23001';

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

const stored = async (): Promise<{ approval_id: string; recorded_by_login: string }[]> =>
  (await fx.admin.query('SELECT approval_id, recorded_by_login FROM portal.approval ORDER BY 1'))
    .rows;

describe('recording an approval', () => {
  it('records what the provisioning API returned, under its id, as the owner login', async () => {
    const recorded = await owner.recordApproval({
      approvalId: A1,
      tenantId: TENANT_A,
      approvedAt: '2026-12-04T10:00:00.000Z',
      scopes: ONBOARDING,
    });
    expect(recorded).toEqual({
      approvalId: A1,
      tenantId: TENANT_A,
      approvedAt: new Date('2026-12-04T10:00:00.000Z'),
      scopes: ONBOARDING,
    });
    expect(await stored()).toEqual([{ approval_id: A1, recorded_by_login: OWNER_LOGIN }]);
    expect(await owner.approvalsOf(TENANT_A)).toEqual([recorded]);
    expect(await owner.approvalsOf(TENANT_B)).toEqual([]);
  });

  it('records a retried click once and returns the approval as it was', async () => {
    const again = await owner.recordApproval({
      approvalId: A1,
      tenantId: TENANT_A,
      approvedAt: new Date('2026-12-04T10:00:00.000Z'),
      scopes: ONBOARDING,
    });
    expect(again.approvalId).toBe(A1);
    expect(await stored()).toHaveLength(1);
  });

  it('refuses the same id with a different tenant, time or scopes, and changes nothing', async () => {
    for (const change of [
      { tenantId: TENANT_B },
      { approvedAt: new Date('2026-12-05T10:00:00Z') },
      { scopes: ['setup'] },
    ]) {
      const error = await rejection(
        owner.recordApproval({
          approvalId: A1,
          tenantId: TENANT_A,
          approvedAt: new Date('2026-12-04T10:00:00.000Z'),
          scopes: ONBOARDING,
          ...change,
        })
      );
      expect(error).toBeInstanceOf(ApprovalConflictError);
    }
    expect(await stored()).toHaveLength(1);
  });

  it('records a departure approval, which has the one scope and no other', async () => {
    const recorded = await owner.recordApproval({
      approvalId: D1,
      tenantId: TENANT_A,
      approvedAt: new Date('2026-12-06T10:00:00Z'),
      scopes: ['departure'],
    });
    expect(recorded.scopes).toEqual(['departure']);
    expect((await owner.approvalsOf(TENANT_A)).map((a) => a.approvalId)).toEqual([A1, D1]);
  });

  it.each([
    ['an id that is not a uuid', { approvalId: 'not-a-uuid' }],
    ['a tenant id that is not a uuid', { tenantId: 'nope' }],
    ['a time that is not one', { approvedAt: 'yesterday' }],
    ['no scopes', { scopes: [] }],
    ['a scope nobody knows', { scopes: ['setup', 'bogus'] }],
    ['a departure mixed with onboarding scopes', { scopes: ['setup', 'departure'] }],
    ['a scope twice', { scopes: ['setup', 'setup'] }],
  ])('refuses %s before it reaches the database', async (_label, change) => {
    const error = await rejection(
      owner.recordApproval({
        approvalId: A2,
        tenantId: TENANT_A,
        approvedAt: new Date(),
        scopes: ONBOARDING,
        ...change,
      })
    );
    expect(error).toBeInstanceOf(InvalidApprovalError);
  });

  it.each([
    ['no scopes', "'{}'", /approval_scopes_shape/],
    ['a scope nobody knows', "'{setup,bogus}'", /approval_scopes_shape/],
    ['a departure mixed with onboarding scopes', "'{setup,departure}'", /approval_scopes_shape/],
  ])(
    'the table refuses %s, to a statement that skips the code',
    async (_label, scopes, pattern) => {
      const error = await rejection(
        fx.admin.query(
          `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES ($1, $2, now(), ${scopes})`,
          [A2, TENANT_A]
        )
      );
      expect(rootMessage(error)).toMatch(pattern);
    }
  );

  it('the table refuses an approval for a tenant that is not registered', async () => {
    const error = await rejection(
      owner.recordApproval({
        approvalId: A2,
        tenantId: '99999999-9999-4999-8999-999999999999',
        approvedAt: new Date(),
        scopes: ONBOARDING,
      })
    );
    expect(rootMessage(error)).toMatch(/approval_tenant_id_tenant_register_tenant_id_fk/);
  });
});

describe('nobody but the owner role writes, and the tenant reads nothing', () => {
  it('the tenant role is refused every statement on the approvals', async () => {
    const tenant = new TenantDb(fx.tenant);
    const error = await rejection(
      tenant.run(bindTenant(TENANT_A), (tx) =>
        tx.execute(sql.raw('SELECT approval_id FROM portal.approval'))
      )
    );
    expect(rootMessage(error)).toMatch(/permission denied for table approval/);
  });

  it.each([
    ['the provisioner', () => fx.provisioner],
    ['the front door', () => fx.prospect],
  ])('the %s cannot read or write them', async (_who, pool) => {
    const role = _who === 'the provisioner' ? 'portal_provisioner' : 'portal_prospect';
    for (const statement of [
      'SELECT approval_id FROM portal.approval',
      `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes) VALUES (gen_random_uuid(), '${TENANT_A}', now(), '{setup}')`,
    ]) {
      expect(await attempt(pool(), role, statement)).toBe(PERMISSION_DENIED);
    }
  });
});

/** The SQLSTATE of a statement run as `role` on `pool`'s login, or undefined when it ran. Never commits. */
async function attempt(
  pool: pg.Pool,
  role: string,
  statement: string
): Promise<string | undefined> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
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

const CHANGES = [
  `UPDATE portal.approval SET scopes = '{setup}'`,
  `UPDATE portal.approval SET tenant_id = '${TENANT_B}'`,
  'DELETE FROM portal.approval',
] as const;

/**
 * Whether every way of changing or removing a recorded approval is refused, as
 * the owner role (on a connection made as the database's administrator, which
 * can assume it). Run inside a transaction a test rolls back.
 */
async function appendOnlyHolds(client: pg.PoolClient): Promise<boolean> {
  for (const statement of [...CHANGES, 'TRUNCATE portal.approval']) {
    await client.query('SAVEPOINT s');
    await client.query('SET LOCAL ROLE portal_owner');
    let refused = false;
    try {
      await client.query(statement);
    } catch {
      refused = true;
    }
    await client.query('ROLLBACK TO SAVEPOINT s');
    if (!refused) return false;
  }
  return true;
}

describe('the approvals are append-only', () => {
  it('UPDATE and DELETE are refused by the grants to the owner role, and the controller', async () => {
    for (const statement of CHANGES) {
      expect(await attempt(fx.owner, 'portal_owner', statement)).toBe(PERMISSION_DENIED);
      expect(await attempt(fx.controller, 'portal_controller', statement)).toBe(PERMISSION_DENIED);
    }
  });

  it.each([
    ['UPDATE', CHANGES[0]],
    ['moving to another tenant', CHANGES[1]],
    ['DELETE', CHANGES[2]],
    ['TRUNCATE', 'TRUNCATE portal.approval'],
  ])(
    'the trigger refuses %s even to the administrator, which no grant could stop',
    async (_label, statement) => {
      const client = await fx.admin.connect();
      try {
        await client.query('BEGIN');
        const error = await rejection(client.query(statement));
        expect((error as { code?: string }).code).toBe(RESTRICT_VIOLATION);
        expect(rootMessage(error)).toMatch(/portal\.approval is append-only/);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
      expect(await stored()).toHaveLength(2);
    }
  );

  it('the trigger still refuses when UPDATE and DELETE are granted by mistake', async () => {
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('GRANT UPDATE, DELETE, TRUNCATE ON portal.approval TO portal_owner');
      expect(await appendOnlyHolds(client)).toBe(true);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  // The sabotage proof. The same check runs in a transaction that is rolled
  // back, first with the triggers dropped and UPDATE, DELETE and TRUNCATE
  // granted (the approval can be changed and taken back: red), then as shipped
  // (it cannot: green).
  it('SABOTAGE: with UPDATE and DELETE allowed it is red; as shipped it is green', async () => {
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('DROP TRIGGER approval_append_only ON portal.approval');
      await client.query('DROP TRIGGER approval_no_truncate ON portal.approval');
      await client.query('GRANT UPDATE, DELETE, TRUNCATE ON portal.approval TO portal_owner');
      expect(await appendOnlyHolds(client)).toBe(false);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      expect(await appendOnlyHolds(client)).toBe(true);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(await stored()).toHaveLength(2);
  });
});

describe('the lists that must not drift', () => {
  it('the scopes are the controller’s own', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL('../../../services/provisioning-controller/src/ports.ts', import.meta.url)
      ),
      'utf8'
    );
    const list = (name: string): string[] => {
      const match = new RegExp(`${name} = \\[([^\\]]*)\\] as const`).exec(source);
      expect(match, name).not.toBeNull();
      return [...match![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    };
    expect(list('APPROVAL_SCOPES')).toEqual([...ONBOARDING_APPROVAL_SCOPES]);
    expect([...list('APPROVAL_SCOPES'), ...list('DEPARTURE_SCOPES')]).toEqual([
      ...ALL_APPROVAL_SCOPES,
    ]);
  });

  it('parses an approval the API returned', () => {
    expect(
      parseApproval({
        approvalId: A1,
        tenantId: TENANT_A,
        approvedAt: '2026-12-04T10:00:00Z',
        scopes: ['setup'],
      }).scopes
    ).toEqual(['setup']);
  });
});
