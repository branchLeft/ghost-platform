import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { bindTenant, COMMENT_CHECKS, TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  createFixture,
  makeLapsedSignup,
  markErased,
  ORG_A,
  TENANT_A,
  tenantNamed,
  type Fixture,
} from '../../data/test/helpers.js';
import * as realApp from '../src/tenant/app.js';
import { Browser, serve, type Running } from './browser.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';
import {
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  OWNER_ORG,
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

const portalOn = (
  origin: string,
  db: TenantDb,
  prospectOrgId?: string,
  { createTenantPortal }: typeof realApp = realApp
) =>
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
  mint({
    org: PROSPECT_ORG,
    client: CLIENT_PORTAL,
    role: 'prospect',
    subject,
    email: `${subject}@example.invalid`,
    emailVerified: true,
    ...over,
  });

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

let joans: string;
let priyas: string;

beforeAll(async () => {
  fixture = await createFixture();
  app = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant), PROSPECT_ORG));
  const prospect = new ProspectDb(fixture.prospect);
  await prospect.signUp(JOAN, 'joans-paper');
  await prospect.signUp(PRIYA, 'priyas-paper');
  joans = await tenantNamed(fixture, 'joans-paper');
  priyas = await tenantNamed(fixture, 'priyas-paper');
}, 60000);

afterAll(async () => {
  await app.close();
  await fixture.close();
  clearMutants();
});

describe('a customer who has signed up and not been approved', () => {
  it('is sent to sign in with a request for their address, which the service answers only if asked', async () => {
    const reply = await new Browser(app.origin).request('/login');
    const scope = new URL(reply.location ?? '').searchParams.get('scope') ?? '';
    expect(scope.split(' ')).toContain('email');
  });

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

describe('a signed-in customer who asks for another customer’s tenant', () => {
  it('is shown their own, or nothing, by address, by changed id and by a direct request', async () => {
    const { browser } = await signIn(customer(JOAN));
    const asked = [
      `/?tenant=${priyas}`,
      `/?tenant_id=${priyas}&org=${ORG_A}`,
      `/${priyas}`,
      `/documents?tenant=${priyas}`,
      `/moderation?tenant=${priyas}`,
      `/erasure?id=${priyas}`,
      `/site-access?tenant=${priyas}`,
    ];
    for (const path of asked) {
      const page = await browser.request(path, {
        headers: { 'x-tenant': priyas, 'x-zitadel-orgid': ORG_A },
      });
      expect(page.body, path).not.toContain(priyas);
      expect(page.body, path).not.toContain(TENANT_A);
    }
    expect((await browser.request(`/?tenant=${priyas}`)).body).toContain(joans);
  });

  it('changes their own settings and never the other’s, whether the form or the address names the other', async () => {
    const db = new TenantDb(fixture.tenant);
    const settingsOf = (tenant: string) => db.moderationSettings(bindTenant(tenant));
    const [joansBefore, priyasBefore] = [await settingsOf(joans), await settingsOf(priyas)];
    const { browser } = await signIn(customer(JOAN));
    const save = (extra: Record<string, string>) => {
      const form = new URLSearchParams(extra);
      for (const check of COMMENT_CHECKS) form.set(`comment.${check}.sensitivity`, 'high');
      return browser.request(`/moderation/save?tenant=${priyas}`, {
        method: 'POST',
        headers: { origin: app.origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
    };
    expect((await save({ tenant: priyas })).status).toBe(400);
    expect(await settingsOf(joans)).toEqual(joansBefore);
    expect((await save({})).location).toBe('/moderation');
    expect(await settingsOf(joans)).not.toEqual(joansBefore);
    expect(await settingsOf(priyas)).toEqual(priyasBefore);
  });
});

describe('a customer whose tenant is erased while they are signed in', () => {
  it('is refused at their next page and form, in the same process', async () => {
    const leaver = 'subject-leaver';
    await new ProspectDb(fixture.prospect).signUp(leaver, 'leavers-paper');
    const tenant = await tenantNamed(fixture, 'leavers-paper');
    const first = (await signIn(customer(leaver))).browser;
    const second = (await signIn(customer(leaver))).browser;
    expect((await first.request('/')).body).toContain(tenant);
    await markErased(fixture, tenant);
    const page = await first.request('/');
    expect(page.status).toBe(403);
    expect(page.body).toContain(
      '<p>There is no site on this log-in now. If you think that is wrong, email us at contact@branchleft.co.uk.</p>',
    );
    const form = await second.request('/moderation/save', {
      method: 'POST',
      headers: { origin: app.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(form.status).toBe(403);
    expect(form.body).toContain(
      '<p>There is no site on this log-in now. If you think that is wrong, email us at contact@branchleft.co.uk.</p>',
    );
    await refused(customer(leaver));
  });

  it('red: a portal that asks only at sign-in goes on serving them', async () => {
    const mutant = await importSabotaged<typeof realApp>(
      'portalThatAsksOnce',
      'rebindEachRequest: true',
      'rebindEachRequest: false',
      'tenant/app.ts'
    );
    const asksOnce = await serve((origin) =>
      portalOn(origin, new TenantDb(fixture.tenant), PROSPECT_ORG, mutant)
    );
    try {
      const lingerer = 'subject-lingerer';
      await new ProspectDb(fixture.prospect).signUp(lingerer, 'lingerers-paper');
      const tenant = await tenantNamed(fixture, 'lingerers-paper');
      const { browser } = await signIn(customer(lingerer), asksOnce);
      await markErased(fixture, tenant);
      const page = await browser.request('/');
      expect(page.status).toBe(200);
      expect(page.body).toContain(tenant);
    } finally {
      await asksOnce.close();
    }
  });
});

describe('who a sign-up does not let in', () => {
  it('refuses a second account that holds the same address, and the right one until its address is confirmed', async () => {
    await refused(customer('subject-second-account', { email: `${JOAN}@example.invalid` }));
    await refused(customer(JOAN, { emailVerified: false }));
    await refused(
      mint({ org: PROSPECT_ORG, client: CLIENT_PORTAL, role: 'prospect', subject: JOAN })
    );
  });

  it('refuses an account in the owner’s organisation, whatever role it holds, though its subject is a customer’s', async () => {
    for (const role of ['owner', 'prospect', 'tenant-admin']) {
      await refused(customer(JOAN, { org: OWNER_ORG, role }));
    }
  });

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
    await new OwnerDb(fixture.owner).expireSignups([]);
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
