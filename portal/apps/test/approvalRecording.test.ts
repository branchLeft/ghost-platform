import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  requestId,
  startRig,
  TENANT_ONE,
  TENANT_THREE,
  TENANT_TWO,
  type Rig,
} from './ownerRequestsRig.js';

// The owner's approval is recorded in the portal database as well as with the
// provisioning API: the controller reads it there. What is written is what the
// API answered with, once per approval, and a refused write is one named step.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const up = async (options?: Parameters<typeof startRig>[0]): Promise<Rig> => {
  rig = await startRig({ registered: [TENANT_ONE, TENANT_TWO, TENANT_THREE], ...options });
  return rig;
};

describe('approving a request records the approval the API returned', () => {
  it('writes the approval id, tenant, time and the three onboarding scopes, and nothing else', async () => {
    const r = await up();
    r.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const reply = await r.post(await r.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.status).toBe(303);
    const [approval] = r.mock.store.listRequests('approved');
    expect(r.recorded).toEqual([
      {
        approvalId: approval!.approval!.approval_id,
        tenantId: TENANT_TWO,
        approvedAt: approval!.approval!.approved_at,
        scopes: ['setup', 'web-address', 'first-deploy'],
      },
    ]);
  });

  it('a repeat sends the same approval again, for the table to keep as one', async () => {
    const r = await up();
    r.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await r.ownerBrowser();
    await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(r.recorded).toHaveLength(2);
    expect(r.recorded[1]).toEqual(r.recorded[0]);
  });

  it('a request that is not found or not approvable records nothing', async () => {
    const r = await up();
    r.mock.store.createRequest(TENANT_ONE, 'professional-enquiry');
    const browser = await r.ownerBrowser();
    await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    await r.post(browser, '/requests/approve', { request_id: requestId(99) });
    await r.post(browser, '/requests/approve', { request_id: 'not-an-id' });
    expect(r.recorded).toEqual([]);
  });

  it('a refused write is a ProvisioningError and says nothing of the table, with the approval already with the API', async () => {
    const r = await up({ recordFails: true });
    r.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const reply = await r.post(await r.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.status).toBe(400);
    expect(reply.body).toContain('<a href="/logout">LOG_OUT_LINK_TEXT</a>');
    expect(r.errors.some((line) => line.includes('ProvisioningError'))).toBe(true);
    // A line carries the error's name alone: the database's message never reaches it or the page.
    expect(r.errors.every((line) => !line.includes('refused by the table'))).toBe(true);
    expect(reply.body).not.toContain('refused by the table');
    expect(r.mock.store.listRequests('approved')).toHaveLength(1);
  });
});

describe('approving a departure records the approval the API returned', () => {
  it('writes one approval with the departure scope alone', async () => {
    const r = await up();
    const reply = await r.post(await r.ownerBrowser(), '/departures/approve', {
      tenant_id: TENANT_TWO,
    });
    expect(reply.status).toBe(303);
    const [departure] = r.mock.store.listDepartures();
    expect(r.recorded).toEqual([
      {
        approvalId: departure!.approval.approval_id,
        tenantId: TENANT_TWO,
        approvedAt: departure!.approval.approved_at,
        scopes: ['departure'],
      },
    ]);
  });

  it('an unknown tenant records nothing, and a refused write is a ProvisioningError', async () => {
    const r = await up();
    await r.post(await r.ownerBrowser(), '/departures/approve', {
      tenant_id: '99999999-9999-4999-8999-999999999999',
    });
    expect(r.recorded).toEqual([]);
    await r.close();
    const failing = await up({ recordFails: true });
    const reply = await failing.post(await failing.ownerBrowser(), '/departures/approve', {
      tenant_id: TENANT_TWO,
    });
    expect(reply.status).toBe(400);
    expect(failing.errors.some((line) => line.includes('ProvisioningError'))).toBe(true);
  });
});
