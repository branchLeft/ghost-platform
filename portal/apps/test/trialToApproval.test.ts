import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, type EstateSettings } from 'ghost-platform-portal-data/owner';
import { TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  attachOrganisation,
  createFixture,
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
import { serve, type Running } from './browser.js';
import { startRig, type Rig } from './ownerRequestsRig.js';
import { portalOn, postForm, signedIn } from './promotionRig.js';

// Trial, sign-up, request, approval, with every part the real one: the customer is made by the
// product's own writers, the provisioning API is the service itself reading its tenants from the
// register as its own login, and the tenant portal and the console write as theirs. Stood in for:
// the job that makes the customer's identity organisation, and the invoice being paid.

const ORG = 'org-from-trial';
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

beforeEach(async () => {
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
    approveAndPlace: (approval, estate, move) => owner.approveAndPlace(approval, estate, move),
  });
}, 60000);
afterEach(async () => {
  await console_.close();
  await portal.close();
  await files.cleanup();
  await fx.close();
});

describe('a customer who signed up from a trial', () => {
  it('asks on the Essentials page and is approved, placed and moved from that same trial', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 1, 'from-trial');
    await attachOrganisation(fx, tenantId, ORG);
    await owner.markPaid(tenantId, 'INV-1');

    const customer = await signedIn(portal.origin, ORG);
    expect((await customer.request('/essentials')).body).toContain('REQUEST_ESSENTIALS');
    const asked = await postForm(customer, portal.origin, '/essentials/request', {
      consent: 'yes',
    });
    expect(asked.location).toBe('/essentials/sent');
    const [request] = api.service.store.listRequests('pending');
    expect(request).toMatchObject({ tenant_id: tenantId, demo_id: demoId });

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
    expect(readOwners(files.files.state)).toEqual([{ tenantId, address: trial?.verifiedAddress }]);
  });

  it('is refused while unpaid, and neither side records an approval', async () => {
    const { tenantId } = await signUpFromTrial(fx, 1, 'unpaid');
    await attachOrganisation(fx, tenantId, ORG);
    const customer = await signedIn(portal.origin, ORG);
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
