import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, type EstateSettings } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  linkTrial,
  nameTenant,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../data/test/helpers.js';
import { requestId, startRig, TENANT_ONE, TENANT_THREE, type Rig } from './ownerRequestsRig.js';

// The console against the real owner role and the real tables: an unpaid customer is not
// approved, the one click that pays and approves leaves one record however often it is repeated,
// and an approval the database holds back waits without stopping the ones after it.

const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 5,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  mediaMode: 'gateway',
};

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  await nameTenant(fx, TENANT_A, 'first-site');
  await linkTrial(fx, TENANT_A);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
});

/** A console wired to the real owner role, with the tenants given as the API's waiting requests. */
async function start(
  tenants: readonly string[],
  extra: Partial<Parameters<typeof startRig>[0]> = {}
): Promise<Rig> {
  rig = await startRig({
    estate: ESTATE,
    registered: [...tenants],
    readiness: (id) => owner.approvalReadinessOf(id, ESTATE),
    markPaid: (id, reference) => owner.markPaid(id, reference),
    approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    ...extra,
  });
  for (const tenant of tenants)
    rig.mock.store.createRequest(tenant, 'essentials', ESSENTIALS_CONSENT);
  return rig;
}

const placementOf = async (id: string) => (await owner.settingsOf(id))?.placement;

describe('an unpaid customer', () => {
  it('is not approved by Approve, and nothing reaches the API or the database', async () => {
    const r = await start([TENANT_ONE]);
    const browser = await r.ownerBrowser();
    const page = (await browser.request('/requests')).body;
    expect(page).toContain('<td>Not paid</td>');
    expect(page).toContain('<button type="submit" disabled>Approve</button>');
    const reply = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests/blocked/not-paid');
    expect(r.approveCalls).toEqual([]);
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);
    expect((await placementOf(TENANT_A))?.host).toBeNull();
  });

  it('is paid, approved and placed by the one click, and repeating it changes nothing more', async () => {
    const r = await start([TENANT_ONE]);
    const browser = await r.ownerBrowser();
    const click = () =>
      r.post(browser, '/requests/pay-and-approve', {
        request_id: requestId(1),
        reference: 'INV-2026-0042',
      });
    expect((await click()).location).toBe('/requests');
    expect(await owner.billingOf(TENANT_A)).toMatchObject({
      paymentState: 'paid',
      billingReference: 'INV-2026-0042',
    });
    expect(await placementOf(TENANT_A)).toEqual({ ring: 'entry', host: 'app-t1', slot: 1 });
    const before = await owner.billingOf(TENANT_A);

    // The request is no longer waiting: the same click is answered with the original approval.
    expect((await click()).location).toBe('/requests');
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
    expect(await owner.billingOf(TENANT_A)).toEqual(before);
    expect(await placementOf(TENANT_A)).toEqual({ ring: 'entry', host: 'app-t1', slot: 1 });
  });

  it('stopping halfway, after paying and before the database took the approval, heals on the next look', async () => {
    let failures = 1;
    const r = await start([TENANT_ONE], {
      approveAndPlace: (approval, estate) =>
        failures-- > 0
          ? Promise.reject(new Error('the connection dropped'))
          : owner.approveAndPlace(approval, estate),
    });
    const browser = await r.ownerBrowser();
    const first = await r.post(browser, '/requests/pay-and-approve', {
      request_id: requestId(1),
      reference: 'INV-2026-0042',
    });
    expect(first.status).toBe(400);
    // Paid, approved by the API, and not yet in the database.
    expect((await owner.billingOf(TENANT_A))?.paymentState).toBe('paid');
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);

    // Opening the queue writes the approval again, by its own id.
    expect((await browser.request('/requests')).body).not.toContain('Approved, waiting for');
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
    expect(await placementOf(TENANT_A)).toEqual({ ring: 'entry', host: 'app-t1', slot: 1 });
  });
});

describe('a tenant with no trial to promote', () => {
  it.each([
    [
      'a customer who signed up with none',
      TENANT_THREE,
      async () => {
        await owner.registerTenant({
          tenantId: TENANT_THREE,
          zitadelOrgId: 'org-no-trial',
          kind: 'REAL',
          tenantName: 'no-trial-site',
        });
        await owner.markPaid(TENANT_THREE, 'INV-3');
      },
    ],
    ['a demo slot the operator registered', TENANT_B, () => Promise.resolve()],
  ] as const)(
    '%s: Approve is refused by name, and neither the API nor the database records it',
    async (_who, tenantId, prepare) => {
      await prepare();
      const r = await start([tenantId]);
      const browser = await r.ownerBrowser();
      const page = (await browser.request('/requests')).body;
      expect(page).toContain('There is no trial to move.');
      expect(page).not.toContain('Mark paid and approve');
      const reply = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
      expect(reply.location).toBe('/requests/blocked/no-trial');
      expect((await browser.request(reply.location ?? '')).body).toContain(
        'There is no trial to move.'
      );
      expect(r.approveCalls).toEqual([]);
      expect(r.mock.store.listRequests('approved')).toEqual([]);
      expect(await owner.approvalsOf(tenantId)).toEqual([]);
    }
  );
});

describe('an approval the database holds back', () => {
  it('waits for payment without stopping the approval after it, and is written once paid', async () => {
    await owner.registerTenant({
      tenantId: TENANT_THREE,
      zitadelOrgId: 'org-second',
      kind: 'REAL',
      tenantName: 'second-site',
    });
    await linkTrial(fx, TENANT_THREE);
    await owner.markPaid(TENANT_THREE, 'INV-2');
    // The console's own look is stale (it says both are ready), so the API takes both and the
    // database is what holds the unpaid one back.
    const r = await start([TENANT_ONE, TENANT_THREE], { readiness: undefined });
    const browser = await r.ownerBrowser();
    const first = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(first.location).toBe('/requests/waiting/not-paid');
    const second = await r.post(browser, '/requests/approve', { request_id: requestId(2) });
    expect(second.location).toBe('/requests');
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);
    expect(await owner.approvalsOf(TENANT_THREE)).toHaveLength(1);

    const waiting = (await browser.request('/requests')).body;
    expect(waiting).toContain('Approved, waiting for payment: 1');
    expect(waiting).not.toContain('Approvals not yet recorded');

    await owner.markPaid(TENANT_A, 'INV-1');
    const healed = (await browser.request('/requests')).body;
    expect(healed).not.toContain('Approved, waiting for');
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
    expect(await placementOf(TENANT_A)).toMatchObject({ host: 'app-t1' });
  });
});
