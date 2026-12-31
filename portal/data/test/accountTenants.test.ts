import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantDb } from '../src/tenant/index.js';
import { tenantRegister } from '../src/schema.js';
import { removeRegisterRow } from './registerRemoval.js';
import { ORG_A, ORG_B, TENANT_A, TENANT_B, createFixture, type Fixture } from './helpers.js';

// A second tenant on the account that holds TENANT_A: one sign-in must reach both.
const TENANT_A_SECOND = '66666666-6666-4666-8666-666666666666';

let fx: Fixture;
let db: TenantDb;

beforeAll(async () => {
  fx = await createFixture();
  db = new TenantDb(fx.tenant);
  const [own] = await fx.adminDb
    .select({ accountId: tenantRegister.accountId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantId, TENANT_A));
  if (!own) throw new Error('TENANT_A must have a register row');
  await fx.adminDb.insert(tenantRegister).values({
    tenantId: TENANT_A_SECOND,
    zitadelOrgId: ORG_A,
    kind: 'REAL',
    accountId: own.accountId,
  });
});

afterAll(async () => {
  await removeRegisterRow(fx, TENANT_A_SECOND);
  await fx.close();
});

describe('the tenants one sign-in reaches', () => {
  it('lists every tenant on the account, not only one', async () => {
    const ids = (await db.tenantsForOrganisation(ORG_A)).map((s) => s.tenantId).sort();
    expect(ids).toEqual([TENANT_A, TENANT_A_SECOND].sort());
  });

  it('admits the first of them as the scope, as before', async () => {
    const first = (await db.tenantsForOrganisation(ORG_A))[0];
    expect((await db.scopeForOrganisation(ORG_A))?.tenantId).toBe(first?.tenantId);
  });

  it("a second account reads none of the first account's tenants", async () => {
    const ids = (await db.tenantsForOrganisation(ORG_B)).map((s) => s.tenantId);
    expect(ids).toEqual([TENANT_B]);
    expect(ids).not.toContain(TENANT_A);
    expect(ids).not.toContain(TENANT_A_SECOND);
  });

  it('lists nothing for a mark, as scopeForOrganisation admits nothing', async () => {
    expect(await db.tenantsForOrganisation('signup:pending-x')).toEqual([]);
  });
});
