import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { OwnerDb } from '../src/owner/index.js';
import { NO_SIGN_IN_ORG_PREFIX, TenantDb, bindTenant } from '../src/tenant/index.js';
import { tenantRegister } from '../src/schema.js';
import {
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  createFixture,
  newAccount,
  type Fixture,
} from './helpers.js';
import { eq, sql } from 'drizzle-orm';

const TENANT_NEW = '44444444-4444-4444-8444-444444444444';
const ORG_NEW = 'org-added-after-start';
const TENANT_NO_LOGIN = '55555555-5555-4555-8555-555555555555';
const NO_LOGIN_ORG = `${NO_SIGN_IN_ORG_PREFIX}demo-tenant`;

let fx: Fixture;
let db: TenantDb;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  db = new TenantDb(fx.tenant);
  owner = new OwnerDb(fx.owner);
});

afterAll(async () => {
  await fx.close();
});

describe('the organisation the tenant portal admits', () => {
  it('has no tenant for an organisation with no row, and finds it once the row is added, in the same process', async () => {
    expect(await db.scopeForOrganisation(ORG_NEW)).toBeNull();
    await owner.registerTenant({ tenantId: TENANT_NEW, zitadelOrgId: ORG_NEW, kind: 'REAL' });
    expect((await db.scopeForOrganisation(ORG_NEW))?.tenantId).toBe(TENANT_NEW);
  });

  it('stops finding a tenant whose row is removed, with no restart', async () => {
    expect((await db.scopeForOrganisation(ORG_NEW))?.tenantId).toBe(TENANT_NEW);
    // The register keeps a row's history, so a removal is modelled as the database's
    // own owner does it: triggers and foreign keys off for this one transaction.
    await fx.adminDb.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.delete(tenantRegister).where(eq(tenantRegister.tenantId, TENANT_NEW));
    });
    expect(await db.scopeForOrganisation(ORG_NEW)).toBeNull();
  });

  it('never admits a row that carries the no-sign-in marker, though the row exists', async () => {
    const accountId = await newAccount(fx.adminDb, NO_LOGIN_ORG);
    await fx.adminDb.insert(tenantRegister).values({
      tenantId: TENANT_NO_LOGIN,
      zitadelOrgId: NO_LOGIN_ORG,
      kind: 'REAL',
      accountId,
    });
    expect(await db.scopeForOrganisation(NO_LOGIN_ORG)).toBeNull();
    expect(await db.scopeForOrganisation(`${NO_SIGN_IN_ORG_PREFIX}anything`)).toBeNull();
  });

  it('gives each organisation its own tenant and the other nothing of it', async () => {
    const a = await db.scopeForOrganisation(ORG_A);
    const b = await db.scopeForOrganisation(ORG_B);
    expect(a?.tenantId).toBe(TENANT_A);
    expect(b?.tenantId).toBe(TENANT_B);
    if (a === null || b === null) throw new Error('both tenants were expected');
    expect(await db.ownRegistration(a)).toMatchObject({ tenantId: TENANT_A });
    expect(await db.ownRegistration(b)).toMatchObject({ tenantId: TENANT_B });
    // A scope for one tenant reads no row of the other.
    expect(await db.ownRegistration(bindTenant(TENANT_B))).not.toMatchObject({
      tenantId: TENANT_A,
    });
  });

  it('refuses, and does not admit, when the database cannot be asked', async () => {
    const closed = new pg.Pool();
    await closed.end();
    await expect(new TenantDb(closed).scopeForOrganisation(ORG_A)).rejects.toThrow();
  });
});
