import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { OwnerDb, pendingOrganisationFor } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { TenantDb } from '../src/tenant/index.js';
import type * as sessionModule from '../src/tenant/session.js';
import { ORG_A, createFixture, makeLapsedSignup, type Fixture } from './helpers.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// The tenant portal finds a customer's tenant by the mark their own sign-up left. Only the
// person's verified subject may be turned into that mark: an organisation id that spells one
// out is refused, or a token's organisation could name any customer's tenant.

const JOAN = 'signup-admission-joan';
const PRIYA = 'signup-admission-priya';

let fx: Fixture;
let db: TenantDb;

beforeAll(async () => {
  fx = await createFixture();
  db = new TenantDb(fx.tenant);
  const prospect = new ProspectDb(fx.prospect);
  await prospect.signUp(JOAN, 'admission-joan');
  await prospect.signUp(PRIYA, 'admission-priya');
}, 60000);

afterAll(async () => {
  await fx.close();
  cleanupSabotageTmp();
});

async function tenantNamed(name: string): Promise<string> {
  const result = await fx.admin.query(
    'SELECT tenant_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  return (result.rows[0] as { tenant_id: string }).tenant_id;
}

describe('the tenant a person signed up', () => {
  it('is found from the sign-up on, by that person alone, and reads its own row only', async () => {
    const joans = await tenantNamed('admission-joan');
    const priyas = await tenantNamed('admission-priya');
    const joan = await db.scopeForSignup(JOAN);
    expect(joan?.tenantId).toBe(joans);
    expect((await db.scopeForSignup(PRIYA))?.tenantId).toBe(priyas);
    if (joan === null) throw new Error('a tenant was expected');
    expect(await db.ownRegistration(joan)).toMatchObject({ tenantId: joans });
  });

  it('is nothing for a person who never signed up, whatever their subject spells', async () => {
    for (const subject of ['nobody', '', ORG_A, pendingOrganisationFor(JOAN)]) {
      expect(await db.scopeForSignup(subject)).toBeNull();
    }
  });

  it('is gone once the sign-up lapses and is let go', async () => {
    const lapsing = '99999999-9999-4999-8999-999999999998';
    await makeLapsedSignup(fx, lapsing, '45 days');
    expect((await db.scopeForSignup(`lapsed-${lapsing}`))?.tenantId).toBe(lapsing);
    await new OwnerDb(fx.owner).expireSignups();
    expect(await db.scopeForSignup(`lapsed-${lapsing}`)).toBeNull();
  });

  it('refuses, and does not admit, when the database cannot be asked', async () => {
    const closed = new pg.Pool();
    await closed.end();
    await expect(new TenantDb(closed).scopeForSignup(JOAN)).rejects.toThrow();
  });
});

describe('an organisation id that spells out a sign-up’s mark', () => {
  it('green: is refused, though a row holds exactly that text', async () => {
    expect(await db.scopeForOrganisation(pendingOrganisationFor(JOAN))).toBeNull();
  });

  it('red: without the colon rule it is given that customer’s tenant', async () => {
    const mutant = await importSabotaged<typeof sessionModule>(
      'tenant/session.ts',
      "if (zitadelOrgId.includes(':')) return null;",
      ''
    );
    const scope = await new mutant.TenantDb(fx.tenant).scopeForOrganisation(
      pendingOrganisationFor(JOAN)
    );
    expect(scope?.tenantId).toBe(await tenantNamed('admission-joan'));
  });
});
