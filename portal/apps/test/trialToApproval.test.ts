import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, type EstateSettings } from 'ghost-platform-portal-data/owner';
import { bindTenant, TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  createFixture,
  registerHolds,
  signUpFromTrial,
  type Fixture,
} from '../../data/test/helpers.js';
import { moveApproval } from '../../data/src/schema.js';
import {
  PortalDbReader,
  PROVISIONING_API_ROLE,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { tenantCredential } from '../../../services/provisioning-controller/src/service/auth.js';
import { readOwners } from '../../../services/provisioning-controller/src/service/stateFile.js';
import { DatabaseTenantSource } from '../../../services/provisioning-controller/src/service/tenantSource.js';
import {
  makeRig as makeServiceRig,
  OWNER_CREDENTIAL,
  TENANT_KEY,
  type Rig as ServiceRig,
  type RunningService,
} from '../../../services/provisioning-controller/test/support/serviceHarness.js';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { approvalRecorder } from '../src/console/requestsScreen.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { serve, type Running } from './browser.js';
import { startRig, type Rig } from './ownerRequestsRig.js';
import { portalOn, postForm, signedInAsCustomer } from './promotionRig.js';

// Trial, sign-up, request, approval, with every part the real one: the customer is made by the
// product's own writers, the provisioning API is the service itself reading its tenants from the
// register as its own login, and the tenant portal and the console write as theirs. The customer
// signs in as the same person who signed up. Stood in for: the invoice being paid.

const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 5,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  mediaMode: 'gateway',
};

let fx: Fixture;
let owner: OwnerDb;
let files: ServiceRig;
let api: RunningService;
let portal: Running;
let console_: Rig;
const errors: string[] = [];
/** What happens after the API has approved and before the console writes: nothing, unless a test says so. */
let beforeWrite: () => Promise<unknown>;

beforeEach(async () => {
  beforeWrite = () => Promise.resolve();
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  files = makeServiceRig();
  api = await files.start({
    now: () => new Date(),
    tenants: new DatabaseTenantSource(
      new PortalDbReader(fx.provisioningApi as unknown as SqlPool, PROVISIONING_API_ROLE),
      { timeoutMs: 5000 }
    ),
  });
  const provisioning = {
    baseUrl: api.baseUrl,
    credentialFor: (tenantId: string) => tenantCredential(TENANT_KEY, tenantId),
  };
  portal = await serve((origin) =>
    portalOn(origin, new TenantDb(fx.tenant), { provisioning }, errors)
  );
  console_ = await startRig({
    baseUrl: api.baseUrl,
    consoleCredential: OWNER_CREDENTIAL,
    estate: ESTATE,
    registeredAmong: (ids) => owner.registeredAmong(ids),
    readiness: (id, demoId) => owner.approvalReadinessOf(id, ESTATE, demoId),
    markPaid: (id, reference) => owner.markPaid(id, reference),
    demoRequest: (demoId) => owner.demoRequest(demoId),
    approveAndPlace: async (approval, estate, move) => {
      await beforeWrite();
      return owner.approveAndPlace(approval, estate, move);
    },
  });
}, 60000);
afterEach(async () => {
  await console_.close();
  await portal.close();
  await files.cleanup();
  await fx.close();
});

describe('a customer who signed up from a trial', () => {
  it.each([
    ['running its first week', 'LIVE'],
    ['extended', 'EXTENDED'],
  ] as const)(
    'with the trial %s, signs in before any approval, asks on the Essentials page, and one Approve places them from that same trial',
    async (_trial, state) => {
      const { tenantId, demoId, subject } = await signUpFromTrial(
        fx,
        1,
        'from-trial',
        undefined,
        state
      );
      const customer = await signedInAsCustomer(portal.origin, subject);
      expect(await owner.approvalsOf(tenantId)).toEqual([]);
      expect((await customer.request('/essentials')).body).toContain('REQUEST_ESSENTIALS');
      // Before approval there is no site to show, only the way to ask for one.
      const before = (await customer.request('/site')).body;
      expect(before).toContain('SITE_NOT_PROMOTED');
      expect(before).not.toContain('SITE_HOSTNAMES_LABEL');
      const asked = await postForm(customer, portal.origin, '/essentials/request', {
        consent: 'yes',
      });
      expect(asked.location).toBe('/essentials/sent');
      const [request] = api.service.store.listRequests('pending');
      expect(request).toMatchObject({ tenant_id: tenantId, demo_id: demoId });
      await owner.markPaid(tenantId, 'INV-1');

      const reply = await console_.post(await console_.ownerBrowser(), '/requests/approve', {
        request_id: request?.request_id ?? '',
      });
      expect(reply.location).toBe('/requests');
      const [approval] = await owner.approvalsOf(tenantId);
      expect((await owner.settingsOf(tenantId))?.placement.host).toBe('app-t1');
      expect(await fx.adminDb.select().from(moveApproval)).toMatchObject([
        {
          approvalId: approval?.approvalId,
          requestId: request?.request_id,
          tenantId,
          demoId,
          state: 'live',
        },
      ]);
      // The address the owner's approval sent is the one the trial was verified with.
      const trial = await owner.demoRequest(demoId);
      expect(readOwners(files.files.state)).toEqual([
        { tenantId, address: trial?.verifiedAddress },
      ]);
      // The same login still opens the same tenant once the site is approved and placed.
      const later = await signedInAsCustomer(portal.origin, subject);
      expect((await later.request('/')).body).toContain(tenantId);
    }
  );

  it('is refused while unpaid, and neither side records an approval', async () => {
    const { tenantId, subject } = await signUpFromTrial(fx, 1, 'unpaid');
    const customer = await signedInAsCustomer(portal.origin, subject);
    await postForm(customer, portal.origin, '/essentials/request', { consent: 'yes' });
    const [request] = api.service.store.listRequests('pending');
    const reply = await console_.post(await console_.ownerBrowser(), '/requests/approve', {
      request_id: request?.request_id ?? '',
    });
    expect(reply.location).toBe('/requests/blocked/not-paid');
    expect(api.service.store.listRequests('approved')).toEqual([]);
    expect(await owner.approvalsOf(tenantId)).toEqual([]);
    expect(await fx.adminDb.select().from(moveApproval)).toEqual([]);
  });
});

describe('a customer who asks for erasure between the approval and its record', () => {
  it('is refused on a page of its own, is kept and not approved, and holds nobody else back', async () => {
    const tenant = new TenantDb(fx.tenant);
    const { tenantId, subject } = await signUpFromTrial(fx, 1, 'erasure-between');
    const other = await signUpFromTrial(fx, 2, 'erasure-other');
    await tenant.requestOwnErasure(bindTenant(other.tenantId));
    const customer = await signedInAsCustomer(portal.origin, subject);
    await postForm(customer, portal.origin, '/essentials/request', { consent: 'yes' });
    await owner.markPaid(tenantId, 'INV-1');
    const [request] = api.service.store.listRequests('pending');
    beforeWrite = () => tenant.requestOwnErasure(bindTenant(tenantId));
    const browser = await console_.ownerBrowser();
    const reply = await console_.post(browser, '/requests/approve', {
      request_id: request?.request_id ?? '',
    });
    expect(reply.location).toBe('/requests/erasure-requested');
    expect((await browser.request('/requests/erasure-requested')).body).toContain(
      'APPROVAL_ERASURE_REQUESTED'
    );
    // The API holds the approval, the database does not.
    const [approved] = api.service.store.listRequests('approved');
    expect(await owner.approvalsOf(tenantId)).toEqual([]);

    /** A console process: what it has refused is forgotten when it starts again. */
    const started = () => {
      const lines: string[] = [];
      const line = (text: string) => void lines.push(text);
      const reconciler = createApprovalReconciler(
        { baseUrl: api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
        approvalRecorder(owner, ESTATE),
        line
      );
      return { expiry: createSignupExpiry(owner, reconciler, createSignupLock(), line), lines };
    };
    const first = started();
    expect(await first.expiry.run()).toEqual({ freed: 1, heldBack: 0 });
    expect(await registerHolds(fx, other.tenantId)).toBe(false);
    expect(await registerHolds(fx, tenantId)).toBe(true);
    await first.expiry.run();
    // Named once, by its id and its reason, however many passes follow.
    expect(first.lines).toEqual([
      `ApprovalReconcile fault: approval ${approved?.approval?.approval_id ?? ''} is refused for good: erasure-requested`,
      'SignupExpiry freed 1, held back 0',
    ]);

    // The erasure is finished and the console starts again: the customer is still not approved.
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
    await started().expiry.run();
    expect(await owner.approvalsOf(tenantId)).toEqual([]);
    expect(await fx.adminDb.select().from(moveApproval)).toEqual([]);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
  });
});
