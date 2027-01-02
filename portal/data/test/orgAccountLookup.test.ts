import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bind, connect, enterRole } from '../src/db.js';
import { tenantRegister } from '../src/schema.js';
import { ORG_A, ORG_B, TENANT_A, TENANT_B, createFixture, type Fixture } from './helpers.js';

// A second tenant in the first account: it shares the account's identity
// organisation, so the organisation must reach both of its tenants.
const TENANT_C = '33333333-3333-4333-8333-333333333333';

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
  const [owner] = await fx.adminDb
    .select({ accountId: tenantRegister.accountId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantId, TENANT_A));
  if (owner === undefined) throw new Error('tenant A has no register row');
  await fx.adminDb.insert(tenantRegister).values({
    tenantId: TENANT_C,
    zitadelOrgId: ORG_A,
    kind: 'REAL',
    accountId: owner.accountId,
  });
});

afterAll(async () => {
  await fx.close();
});

/** The tenant ids the register shows to a session bound to one identity organisation. */
async function tenantsSeenBy(organisation: string): Promise<string[]> {
  const raw = connect(fx.tenant);
  const rows = await raw.transaction(async (tx) => {
    await enterRole(tx, 'portal_tenant');
    await bind(tx, 'portal.organisation_id', organisation);
    return tx.select({ tenantId: tenantRegister.tenantId }).from(tenantRegister);
  });
  return rows.map((row) => row.tenantId).sort();
}

describe('the identity organisation resolves through the account', () => {
  it('lets a second tenant of one account share its organisation', async () => {
    const [row] = await fx.adminDb
      .select({ zitadelOrgId: tenantRegister.zitadelOrgId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantId, TENANT_C));
    expect(row?.zitadelOrgId).toBe(ORG_A);
  });

  it('shows an organisation every tenant of its account, and no other tenant', async () => {
    expect(await tenantsSeenBy(ORG_A)).toEqual([TENANT_A, TENANT_C].sort());
  });

  it('shows a second account none of the first account’s tenants', async () => {
    expect(await tenantsSeenBy(ORG_B)).toEqual([TENANT_B]);
    expect(await tenantsSeenBy(ORG_B)).not.toContain(TENANT_A);
    expect(await tenantsSeenBy(ORG_B)).not.toContain(TENANT_C);
  });
});
