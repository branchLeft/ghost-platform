import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALLBACK_PATH } from 'ghost-platform-identity/dist/index.js';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../data/test/helpers.js';
import {
  demoStateEvent,
  professionalEnquiry,
  supportAccessRequest,
  tenantErasureRequest,
  trialErasureDay,
} from '../../data/src/schema.js';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createOwnerConsole } from '../src/console/app.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_CONSOLE,
  CLIENT_PORTAL,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  OWNER_ORG,
  PROJECT_ID,
  PROSPECT_ORG,
} from './idp.js';

let fixture: Fixture;
let app: Running;

const postForm = (browser: Browser, path: string, body: string, origin = app.origin) =>
  browser.request(path, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
let failing = false;
let ownerData: OwnerDb;
const issuer = new FakeIssuer();

beforeAll(async () => {
  fixture = await createFixture();
  const db = new OwnerDb(fixture.owner);
  ownerData = db;
  await db.recordReading(
    TENANT_A,
    [
      'drain_sidecar_drained 0\ndrain_sidecar_ghost_version_info{version="6.55.0"} 1\ndrain_sidecar_version_match 1',
    ],
    new Date('2026-10-01T10:00:00Z')
  );
  await db.recordReading(
    TENANT_B,
    [
      'drain_sidecar_drained 1',
      'drain_sidecar_drained 0\ndrain_sidecar_ghost_version_info{version="6.54.0"} 1\ndrain_sidecar_version_match 0',
    ],
    new Date('2026-10-02T10:00:00Z')
  );
  app = await serve((origin) =>
    createOwnerConsole({
      issuer: ISSUER,
      clientId: CLIENT_CONSOLE,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      customerPortalOrigin: 'https://portal.example.test',
      ownerOrgId: OWNER_ORG,
      db: {
        listHealth: () => (failing ? Promise.reject(new Error('down')) : db.listHealth()),
        listSupportRequests: () => db.listSupportRequests(),
        listErasureRequests: () => db.listErasureRequests(),
        erasuresWaiting: () => db.erasuresWaiting(),
        waitingCount: () => db.waitingCount(),
        trialErasures: () => db.trialErasures(),
        countProfessionalEnquiries: () => db.countProfessionalEnquiries(),
        markSupportRequestDealtWith: (tenantId: string) => db.markSupportRequestDealtWith(tenantId),
      } as OwnerDb,
      secureCookies: false,
      clock: () => NOW,
      fetch: issuer.fetch,
      fetchKeys: async () => jwks,
    })
  );
});

afterAll(async () => {
  await app.close();
  await fixture.close();
});

const ownerToken = (): string => mint({ org: OWNER_ORG, client: CLIENT_CONSOLE, role: 'owner' });

describe('the owner console', () => {
  it('refuses an unparseable request target with 400 and keeps serving', async () => {
    const browser = new Browser(app.origin);
    expect((await browser.request('//[')).status).toBe(400);
    expect((await browser.request('/healthz')).body).toBe('ok');
  });

  it('shows the owner every registered tenant', async () => {
    const browser = new Browser(app.origin);
    expect((await browser.finish(issuer.issue(ownerToken()))).status).toBe(302);
    const page = await browser.request('/');
    expect(page.status).toBe(200);
    expect(page.body).toContain(TENANT_A);
    expect(page.body).toContain(TENANT_B);
    expect(page.body).toContain('<h1>Home.</h1>');
    expect(page.body).toContain('ADMIN CONSOLE');
  });

  it("shows the owner every tenant's health and version, with the reverted tenant's mismatch dated", async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    const page = await browser.request('/');
    expect(page.body).toContain('6.55.0');
    expect(page.body).toContain('VERSION_MATCHES');
    expect(page.body).toContain('6.54.0');
    expect(page.body).toContain('VERSION_MISMATCH');
    expect(page.body).toContain('MISMATCH_SINCE');
    expect(page.body).toContain('2026-10-02');
  });

  it('lists every tenant asking for support access, oldest first, in one page', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    const empty = await browser.request('/');
    expect(empty.body).toContain('SUPPORT_REQUESTS_PENDING 0');
    await fixture.adminDb
      .insert(supportAccessRequest)
      .values({ tenantId: TENANT_B, requestedAt: new Date('2027-01-14T09:00:00Z') });
    await fixture.adminDb
      .insert(supportAccessRequest)
      .values({ tenantId: TENANT_A, requestedAt: new Date('2027-01-14T10:00:00Z') });
    try {
      const page = await browser.request('/');
      expect(page.body).toContain('SUPPORT_REQUESTS_PENDING 2');
      expect(page.body).toContain('2027-01-14T09:00:00.000Z');
      expect(page.body).toContain('2027-01-14T10:00:00.000Z');
      const queue = page.body.slice(page.body.indexOf('SUPPORT_REQUESTS_PENDING'));
      expect(queue.indexOf(TENANT_B)).toBeGreaterThan(-1);
      expect(queue.indexOf(TENANT_B)).toBeLessThan(queue.indexOf(TENANT_A));
      expect(await ownerData.listSupportRequests()).toHaveLength(2);
    } finally {
      await fixture.adminDb.delete(supportAccessRequest);
    }
  });

  it('lists every tenant erasure request with its status, waiting ones counted, and no button to act on one', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    expect((await browser.request('/')).body).toContain('ERASURE_REQUESTS_WAITING 0');
    await fixture.adminDb
      .insert(tenantErasureRequest)
      .values({ tenantId: TENANT_A, requestedAt: new Date('2027-01-14T09:00:00Z') });
    await fixture.adminDb.insert(tenantErasureRequest).values({
      tenantId: TENANT_B,
      requestedAt: new Date('2027-01-13T09:00:00Z'),
      status: 'key_destroyed',
      keyDestroyedAt: new Date('2027-01-15T09:00:00Z'),
    });
    try {
      const page = await browser.request('/');
      expect(page.body).toContain('ERASURE_REQUESTS_WAITING 1');
      const queue = page.body.slice(page.body.indexOf('ERASURE_REQUESTS_HEADING'));
      // Waiting first, then the recorded one with its moment.
      expect(queue.indexOf(TENANT_A)).toBeLessThan(queue.indexOf(TENANT_B));
      expect(queue).toContain('ERASURE_STATUS_REQUESTED');
      expect(queue).toContain('ERASURE_STATUS_KEY_DESTROYED');
      expect(queue).toContain('2027-01-15T09:00:00.000Z');
      expect(queue).not.toContain('<form');
      expect(queue).not.toContain('<button');
    } finally {
      await fixture.adminDb.delete(tenantErasureRequest);
    }
  });

  it('shows how many trial records were erased and held back, and when, once the rule has run', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    expect((await browser.request('/')).body).toContain('TRIAL_ERASURE_NOT_RUN_YET');
    try {
      await fixture.adminDb.insert(trialErasureDay).values([
        { day: '2026-10-01', erased: 2, heldBack: 5, ranAt: new Date('2026-10-01T23:50:00Z') },
        { day: '2026-10-02', erased: 1, heldBack: 3, ranAt: new Date('2026-10-02T09:15:00Z') },
      ]);
      const { body } = await browser.request('/');
      expect(body).toContain('TRIAL_RECORDS_ERASED 3<');
      expect(body).toContain('TRIAL_RECORDS_HELD_BACK 3<');
      expect(body).toContain('TRIAL_ERASURE_LAST_RUN 2026-10-02T09:15:00.000Z');
      expect(body).not.toContain('TRIAL_ERASURE_NOT_RUN_YET');
    } finally {
      await fixture.adminDb.delete(trialErasureDay);
    }
  });

  it('shows how many demo requests are on the waiting list, and the count rises by one', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    expect((await browser.request('/')).body).toContain('Trials waiting for a place: 0');
    const provisioner = new ProvisionerDb(fixture.provisioner);
    try {
      for (const expected of [1, 2]) {
        const demoId = randomUUID();
        await provisioner.beginDemo(demoId);
        await provisioner.transition(demoId, 'WAITING');
        expect((await browser.request('/')).body).toContain(
          `Trials waiting for a place: ${expected}`
        );
      }
      // A demo that is served leaves the count.
      const [first] = await provisioner.run((tx) =>
        tx.select({ demoId: demoStateEvent.demoId }).from(demoStateEvent)
      );
      await provisioner.transition(first!.demoId, 'CLAIMED');
      expect((await browser.request('/')).body).toContain('Trials waiting for a place: 1');
    } finally {
      await fixture.adminDb.delete(demoStateEvent);
    }
  });

  it('shows how many Professional enquiries have been sent, and the count rises by one', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    expect((await browser.request('/')).body).toContain('Professional enquiries: 0');
    try {
      await fixture.adminDb.insert(professionalEnquiry).values({ tenantId: TENANT_A });
      expect((await browser.request('/')).body).toContain('Professional enquiries: 1');
      await fixture.adminDb.insert(professionalEnquiry).values({ tenantId: TENANT_A });
      expect((await browser.request('/')).body).toContain('Professional enquiries: 2');
    } finally {
      await fixture.adminDb.delete(professionalEnquiry);
    }
  });

  it('lists open requests first, then the ones dealt with', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    await fixture.adminDb.insert(supportAccessRequest).values({
      tenantId: TENANT_A,
      requestedAt: new Date('2027-01-14T09:00:00Z'),
      status: 'dealt_with',
    });
    await fixture.adminDb
      .insert(supportAccessRequest)
      .values({ tenantId: TENANT_B, requestedAt: new Date('2027-01-14T10:00:00Z') });
    try {
      const page = await browser.request('/');
      expect(page.body).toContain('SUPPORT_REQUESTS_PENDING 1');
      const queue = page.body.slice(page.body.indexOf('SUPPORT_REQUESTS_PENDING'));
      expect(queue.indexOf(TENANT_B)).toBeLessThan(queue.indexOf(TENANT_A));
      expect(queue.match(/action="\/support-requests\/dealt-with"/g)).toHaveLength(1);
    } finally {
      await fixture.adminDb.delete(supportAccessRequest);
    }
  });

  it('marks an open request dealt with, keeps the row, and redirects home', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    await fixture.adminDb.insert(supportAccessRequest).values({ tenantId: TENANT_A });
    try {
      const reply = await postForm(browser, '/support-requests/dealt-with', `tenant=${TENANT_A}`);
      expect(reply.status).toBe(303);
      expect(reply.location).toBe('/');
      const rows = await fixture.adminDb.select().from(supportAccessRequest);
      expect(rows.map((row) => [row.tenantId, row.status])).toEqual([[TENANT_A, 'dealt_with']]);
      const page = await browser.request('/');
      expect(page.body).toContain('SUPPORT_REQUESTS_PENDING 0');
      expect(page.body).toContain('SUPPORT_REQUEST_STATUS_DEALT_WITH');
    } finally {
      await fixture.adminDb.delete(supportAccessRequest);
    }
  });

  it('refuses the mark from another origin, from none, from a visitor not signed in, and for a tenant id that is not one', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    await fixture.adminDb.insert(supportAccessRequest).values({ tenantId: TENANT_A });
    try {
      const other = await postForm(
        browser,
        '/support-requests/dealt-with',
        `tenant=${TENANT_A}`,
        'https://evil.example'
      );
      expect(other.status).toBe(403);
      const none = await browser.request('/support-requests/dealt-with', { method: 'POST' });
      expect(none.status).toBe(403);
      const lone = await postForm(
        new Browser(app.origin),
        '/support-requests/dealt-with',
        `tenant=${TENANT_A}`
      );
      expect(lone.status).toBe(302);
      expect(lone.location).toBe('/login');
      const bad = await postForm(browser, '/support-requests/dealt-with', 'tenant=not-a-tenant');
      expect(bad.status).toBe(400);
      const rows = await fixture.adminDb.select().from(supportAccessRequest);
      expect(rows.map((row) => row.status)).toEqual(['open']);
    } finally {
      await fixture.adminDb.delete(supportAccessRequest);
    }
  });

  it('serves the mark as a post only', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    expect((await browser.request('/support-requests/dealt-with')).status).toBe(405);
  });

  // Browsers do not isolate cookies by port, so on loopback development the
  // tenant portal and this console share one cookie jar. Each must keep to its
  // own names, or signing in to one would replace the other's session. The
  // tenant portal's names are asserted in tenantPortal.test.ts and
  // loginStart.test.ts (`portal_session`, `portal_login`); this pins the
  // console to a disjoint pair.
  it('keeps its own cookie names, disjoint from the tenant portal', async () => {
    const browser = new Browser(app.origin);
    const state = await browser.begin();
    expect(browser.cookie('console_login')).toBeDefined();
    expect(browser.cookie('portal_login')).toBeUndefined();
    const done = await browser.request(
      `${CALLBACK_PATH}?code=${issuer.issue(ownerToken())}&state=${state}`
    );
    expect(done.status).toBe(302);
    expect(browser.cookie('console_session')).toBeDefined();
    expect(browser.cookie('portal_session')).toBeUndefined();
    expect(browser.cookie('portal_login')).toBeUndefined();
  });

  it('sends an unsigned visitor to sign in', async () => {
    const reply = await new Browser(app.origin).request('/');
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/login');
  });

  it('refuses a tenant administrator holding the tenant role, in either client', async () => {
    for (const client of [CLIENT_PORTAL, CLIENT_CONSOLE]) {
      const browser = new Browser(app.origin);
      const token = mint({ org: ORG_A, client, role: 'tenant-admin' });
      expect((await browser.finish(issuer.issue(token))).status).toBe(403);
      expect((await browser.request('/')).status).toBe(302);
    }
  });

  it('refuses a customer by the login they signed up with, in either client', async () => {
    for (const client of [CLIENT_PORTAL, CLIENT_CONSOLE]) {
      const browser = new Browser(app.origin);
      const token = mint({
        org: PROSPECT_ORG,
        client,
        role: 'prospect',
        email: 'customer@example.invalid',
        emailVerified: true,
      });
      expect((await browser.finish(issuer.issue(token))).status).toBe(403);
      expect((await browser.request('/')).status).toBe(302);
    }
  });

  it('refuses a tenant organisation even if its user were handed the owner role', async () => {
    const browser = new Browser(app.origin);
    const token = mint({ org: ORG_B, client: CLIENT_CONSOLE, role: 'owner' });
    expect((await browser.finish(issuer.issue(token))).status).toBe(403);
  });

  it("refuses the owner's token issued to the portal client", async () => {
    const browser = new Browser(app.origin);
    const token = mint({ org: OWNER_ORG, client: CLIENT_PORTAL, role: 'owner' });
    expect((await browser.finish(issuer.issue(token))).status).toBe(403);
    expect((await browser.request('/')).status).toBe(302);
  });

  it('refuses the owner organisation holding only the tenant role', async () => {
    const browser = new Browser(app.origin);
    const token = mint({ org: OWNER_ORG, client: CLIENT_CONSOLE, role: 'tenant-admin' });
    expect((await browser.finish(issuer.issue(token))).status).toBe(403);
  });

  it('answers a failing read with a fixed error and no detail', async () => {
    const browser = new Browser(app.origin);
    await browser.finish(issuer.issue(ownerToken()));
    failing = true;
    const reply = await browser.request('/');
    failing = false;
    expect(reply.status).toBe(500);
    expect(reply.body).toContain('Something went wrong on our side.');
  });
});
