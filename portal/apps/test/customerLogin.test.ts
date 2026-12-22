import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  createFixture,
  makeLapsedSignup,
  ORG_A,
  TENANT_A,
  type Fixture,
} from '../../data/test/helpers.js';
import { createTenantPortal } from '../src/tenant/app.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  PROJECT_ID,
  PROSPECT_ORG,
  type TokenSpec,
} from './idp.js';

// A customer signs in to the tenant portal with the login they signed up with, from the
// moment they sign up. Every customer's login is in the one prospect organisation, so the
// tenant is found by the person, and nobody reaches a tenant they did not sign up.

const JOAN = 'subject-joan';
const PRIYA = 'subject-priya';

let fixture: Fixture;
let app: Running;
const issuer = new FakeIssuer();

const portalOn = (origin: string, db: TenantDb, prospectOrgId?: string) =>
  createTenantPortal({
    issuer: ISSUER,
    clientId: CLIENT_PORTAL,
    projectId: PROJECT_ID,
    ...(prospectOrgId === undefined ? {} : { prospectOrgId }),
    publicOrigin: origin,
    db,
    secureCookies: false,
    clock: () => NOW,
    fetch: issuer.fetch,
    fetchKeys: async () => jwks,
    sessionSeconds: 600,
  });

const customer = (subject: string, over: Partial<TokenSpec> = {}): string =>
  mint({ org: PROSPECT_ORG, client: CLIENT_PORTAL, role: 'prospect', subject, ...over });

async function signIn(jwt: string, at: Running = app) {
  const browser = new Browser(at.origin);
  const reply = await browser.finish(issuer.issue(jwt));
  return { browser, status: reply.status };
}

async function refused(jwt: string, at: Running = app): Promise<void> {
  const { browser, status } = await signIn(jwt, at);
  expect(status).toBe(403);
  expect(browser.cookie('portal_session')).toBeUndefined();
}

async function tenantNamed(name: string): Promise<string> {
  const result = await fixture.admin.query(
    'SELECT tenant_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  return (result.rows[0] as { tenant_id: string }).tenant_id;
}

let joans: string;
let priyas: string;

beforeAll(async () => {
  fixture = await createFixture();
  app = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant), PROSPECT_ORG));
  const prospect = new ProspectDb(fixture.prospect);
  await prospect.signUp(JOAN, 'joans-paper');
  await prospect.signUp(PRIYA, 'priyas-paper');
  joans = await tenantNamed('joans-paper');
  priyas = await tenantNamed('priyas-paper');
}, 60000);

afterAll(async () => {
  await app.close();
  await fixture.close();
});

describe('a customer who has signed up and not been approved', () => {
  it('signs in with the login they signed up with and sees their own tenant, not another customer’s', async () => {
    expect(await new OwnerDb(fixture.owner).approvalsOf(joans)).toEqual([]);
    for (const [subject, own, other] of [
      [JOAN, joans, priyas],
      [PRIYA, priyas, joans],
    ] as const) {
      const { browser, status } = await signIn(customer(subject));
      expect(status).toBe(302);
      const page = await browser.request('/');
      expect(page.status).toBe(200);
      expect(page.body).toContain(own);
      expect(page.body).not.toContain(other);
      expect(page.body).not.toContain(TENANT_A);
    }
  });
});

describe('who a sign-up does not let in', () => {
  it('refuses a person in the prospect organisation who never signed up', async () => {
    await refused(customer('subject-who-only-tried'));
  });

  it('refuses the right person holding a token for the wrong client, role, organisation, issuer or signature', async () => {
    await refused(customer(JOAN, { client: 'client-prospect' }));
    await refused(customer(JOAN, { client: 'client-console' }));
    await refused(customer(JOAN, { role: 'owner' }));
    await refused(customer(JOAN, { role: 'tenant-admin' }));
    await refused(customer(JOAN, { org: 'org-someone-elses' }));
    await refused(customer(JOAN, { issuer: 'https://evil.example.test' }));
    const [header, payload] = customer(JOAN).split('.');
    await refused(`${header}.${payload}.AAAA`);
  });

  it('refuses a customer whose sign-up lapsed, once it is let go', async () => {
    const lapsing = '99999999-9999-4999-8999-999999999999';
    await makeLapsedSignup(fixture, lapsing, '45 days');
    expect((await signIn(customer(`lapsed-${lapsing}`))).status).toBe(302);
    await new OwnerDb(fixture.owner).expireSignups();
    await refused(customer(`lapsed-${lapsing}`));
  });

  it('refuses every customer when the portal has not been given the prospect organisation', async () => {
    const without = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant)));
    try {
      await refused(customer(JOAN), without);
    } finally {
      await without.close();
    }
  });

  it('starts no session when the register cannot be asked', async () => {
    const dead = new pg.Pool();
    await dead.end();
    const failing = await serve((origin) => portalOn(origin, new TenantDb(dead), PROSPECT_ORG));
    try {
      const { browser, status } = await signIn(customer(JOAN), failing);
      expect(status).toBe(503);
      expect(browser.cookie('portal_session')).toBeUndefined();
    } finally {
      await failing.close();
    }
  });
});

describe('the two ways in stay apart', () => {
  it('admits nobody new when a register row names the prospect organisation itself', async () => {
    const wrong = '77777777-7777-4777-8777-777777777778';
    await new OwnerDb(fixture.owner).registerTenant({
      tenantId: wrong,
      zitadelOrgId: PROSPECT_ORG,
      kind: 'REAL',
    });
    await refused(customer('subject-who-only-tried'));
    await refused(customer('subject-who-only-tried', { role: 'tenant-admin' }));
    const { browser } = await signIn(customer(JOAN));
    const page = await browser.request('/');
    expect(page.body).toContain(joans);
    expect(page.body).not.toContain(wrong);
  });

  it('still admits a user of an organisation the register names, by the tenant role alone', async () => {
    const { browser, status } = await signIn(
      mint({ org: ORG_A, client: CLIENT_PORTAL, role: 'tenant-admin' })
    );
    expect(status).toBe(302);
    expect((await browser.request('/')).body).toContain(TENANT_A);
    await refused(mint({ org: ORG_A, client: CLIENT_PORTAL, role: 'prospect' }));
  });
});
