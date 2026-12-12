import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { NO_SIGN_IN_ORG_PREFIX, TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  createFixture,
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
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
  OWNER_ORG,
  PROJECT_ID,
} from './idp.js';

// The portal admits the organisations its register holds, asked at each
// sign-in, so a customer added after the process started signs in with no
// restart and a removed one cannot start another sign-in.

const ORG_NEW = 'org-added-after-start';
const TENANT_NEW = '66666666-6666-4666-8666-666666666666';
const NO_SIGN_IN_ORG = `${NO_SIGN_IN_ORG_PREFIX}demo-tenant`;
const TENANT_NO_SIGN_IN = '77777777-7777-4777-8777-777777777777';

let fixture: Fixture;
let owner: OwnerDb;
let app: Running;
const issuer = new FakeIssuer();

const portalOn = (origin: string, db: TenantDb) =>
  createTenantPortal({
    issuer: ISSUER,
    clientId: CLIENT_PORTAL,
    projectId: PROJECT_ID,
    publicOrigin: origin,
    db,
    secureCookies: false,
    clock: () => NOW,
    fetch: issuer.fetch,
    fetchKeys: async () => jwks,
    sessionSeconds: 600,
  });

const token = (org: string, client = CLIENT_PORTAL, role = 'tenant-admin'): string =>
  mint({ org, client, role });

const signIn = (browser: Browser, jwt: string) => browser.finish(issuer.issue(jwt));

beforeAll(async () => {
  fixture = await createFixture();
  owner = new OwnerDb(fixture.owner);
  app = await serve((origin) => portalOn(origin, new TenantDb(fixture.tenant)));
});

afterAll(async () => {
  await app.close();
  await fixture.close();
});

describe('a customer added to the register after the portal started', () => {
  it('is refused before its row exists, signs in once it does, and is refused again when it is removed, in one process', async () => {
    const before = new Browser(app.origin);
    expect((await signIn(before, token(ORG_NEW))).status).toBe(403);
    expect(before.cookie('portal_session')).toBeUndefined();

    await owner.registerTenant({ tenantId: TENANT_NEW, zitadelOrgId: ORG_NEW, kind: 'REAL' });

    const after = new Browser(app.origin);
    expect((await signIn(after, token(ORG_NEW))).status).toBe(302);
    const page = await after.request('/');
    expect(page.status).toBe(200);
    expect(page.body).toContain(TENANT_NEW);

    // The register keeps a row's history, so a removal is modelled as the
    // database's owner would do it: triggers and keys off for one transaction.
    const client = await fixture.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query('DELETE FROM portal.tenant_register WHERE tenant_id = $1', [TENANT_NEW]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const removed = new Browser(app.origin);
    expect((await signIn(removed, token(ORG_NEW))).status).toBe(403);
    expect(removed.cookie('portal_session')).toBeUndefined();
  });

  it('shows the new tenant nothing of the others, and the others nothing of it', async () => {
    const newcomer = 'org-second-newcomer';
    const newcomerTenant = '88888888-8888-4888-8888-888888888888';
    await owner.registerTenant({
      tenantId: newcomerTenant,
      zitadelOrgId: newcomer,
      kind: 'REAL',
    });
    const mine = new Browser(app.origin);
    await signIn(mine, token(newcomer));
    const own = await mine.request('/');
    expect(own.body).toContain(newcomerTenant);
    expect(own.body).not.toContain(TENANT_A);
    expect(own.body).not.toContain(TENANT_B);

    for (const [org, tenant] of [
      [ORG_A, TENANT_A],
      [ORG_B, TENANT_B],
    ] as const) {
      const other = new Browser(app.origin);
      await signIn(other, token(org));
      const page = await other.request('/');
      expect(page.body).toContain(tenant);
      expect(page.body).not.toContain(newcomerTenant);
    }
  });
});

describe('what the register does not admit', () => {
  it('refuses an organisation that has no row', async () => {
    const browser = new Browser(app.origin);
    expect((await signIn(browser, token('org-never-registered'))).status).toBe(403);
  });

  it('refuses a row that is not allowed to sign in, though it exists and the role is held', async () => {
    await owner.registerTenant({
      tenantId: TENANT_NO_SIGN_IN,
      zitadelOrgId: NO_SIGN_IN_ORG,
      kind: 'REAL',
    });
    const browser = new Browser(app.origin);
    expect((await signIn(browser, token(NO_SIGN_IN_ORG))).status).toBe(403);
    expect(browser.cookie('portal_session')).toBeUndefined();
  });

  it('refuses the owner organisation, which has no tenant row, even holding the tenant role', async () => {
    const browser = new Browser(app.origin);
    expect((await signIn(browser, token(OWNER_ORG))).status).toBe(403);
  });

  it('keeps the other checks as strict: a registered organisation is still refused for the wrong client, role, issuer or signature', async () => {
    const wrongClient = new Browser(app.origin);
    expect((await signIn(wrongClient, token(ORG_A, 'client-console'))).status).toBe(403);
    const wrongRole = new Browser(app.origin);
    expect((await signIn(wrongRole, token(ORG_A, CLIENT_PORTAL, 'owner'))).status).toBe(403);
    const wrongIssuer = new Browser(app.origin);
    expect(
      (
        await signIn(
          wrongIssuer,
          mint({
            org: ORG_A,
            client: CLIENT_PORTAL,
            role: 'tenant-admin',
            issuer: 'https://evil.example.test',
          })
        )
      ).status
    ).toBe(403);
    const forged = new Browser(app.origin);
    const [header, payload] = token(ORG_A).split('.');
    expect((await signIn(forged, `${header}.${payload}.AAAA`)).status).toBe(403);
  });
});

describe('when the register cannot be asked', () => {
  it('refuses a registered organisation, and never admits it', async () => {
    const dead = new pg.Pool();
    await dead.end();
    const failing = await serve((origin) => portalOn(origin, new TenantDb(dead)));
    try {
      const browser = new Browser(failing.origin);
      expect((await signIn(browser, token(ORG_A))).status).toBe(403);
      expect(browser.cookie('portal_session')).toBeUndefined();
      expect((await browser.request('/')).status).toBe(302);
    } finally {
      await failing.close();
    }
  });
});
