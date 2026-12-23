import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NoPlacementCapacityError,
  TenantReturnRefusedError,
  TenantTrialError,
  type EstateSettings,
} from 'ghost-platform-portal-data/owner';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { OWNER_CREDENTIAL, requestId, startRig, TENANT_ONE, type Rig } from './ownerRequestsRig.js';

// An approval for a tenant that has left is refused for good, and the reconcile does not ask
// again; an estate with no room is refused too, but only for now, so it is tried every pass.

const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 1,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'e'.repeat(64)}`,
  mediaMode: 'gateway',
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** A console whose writer refuses every approval with `refusal`, counting the calls. */
async function refusing(refusal: Error, lands: string): Promise<{ calls: () => number; rig: Rig }> {
  let calls = 0;
  const started = await startRig({
    registered: [TENANT_ONE],
    estate: ESTATE,
    approveAndPlace: () => {
      calls += 1;
      return Promise.reject(refusal);
    },
  });
  rig = started;
  started.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
  const reply = await started.post(await started.ownerBrowser(), '/requests/approve', {
    request_id: requestId(1),
  });
  // The API has the approval; the owner is sent to the page that says what happens next.
  expect(reply.status).toBe(303);
  expect(reply.location).toBe(lands);
  return { calls: () => calls, rig: started };
}

describe('the reconcile and an approval that is refused', () => {
  it('does not try an approval again once its tenant has left, and does not count it failed', async () => {
    const { calls, rig: started } = await refusing(
      new TenantReturnRefusedError(),
      '/requests/return-refused'
    );
    const afterClick = calls();
    const reconciler = createApprovalReconciler(
      { baseUrl: started.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      () => Promise.reject(new TenantReturnRefusedError())
    );
    expect(await reconciler.run()).toEqual({
      seen: 1,
      recorded: 0,
      failed: 0,
      missing: 0,
      tenants: [TENANT_ONE],
      refused: 1,
    });
    expect(afterClick).toBe(1);
  });

  it.each(['no-trial', 'other-trial'] as const)(
    'refuses for good, by name, an approval the API holds that the database finds %s for',
    async (reason) => {
      const { rig: started } = await refusing(
        new TenantTrialError(reason),
        `/requests/blocked/${reason}`
      );
      const reconciler = createApprovalReconciler(
        { baseUrl: started.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
        () => Promise.reject(new TenantTrialError(reason))
      );
      expect(await reconciler.run()).toMatchObject({ failed: 0, refused: 1 });
    }
  );

  it('asks the writer once only, over repeated passes', async () => {
    const { rig: started } = await refusing(
      new TenantReturnRefusedError(),
      '/requests/return-refused'
    );
    let asked = 0;
    const reconciler = createApprovalReconciler(
      { baseUrl: started.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      () => {
        asked += 1;
        return Promise.reject(new TenantReturnRefusedError());
      }
    );
    await reconciler.run();
    await reconciler.run();
    await reconciler.run();
    expect(asked).toBe(1);
  });

  it('tries an approval again every pass while the estate is full', async () => {
    const { rig: started } = await refusing(
      new NoPlacementCapacityError(),
      '/requests/waiting/no-free-place'
    );
    let asked = 0;
    const reconciler = createApprovalReconciler(
      { baseUrl: started.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      () => {
        asked += 1;
        return Promise.reject(new NoPlacementCapacityError());
      }
    );
    expect(await reconciler.run()).toEqual({
      seen: 1,
      recorded: 0,
      failed: 0,
      missing: 0,
      tenants: [TENANT_ONE],
      waiting: { 'no-free-place': 1 },
    });
    await reconciler.run();
    expect(asked).toBe(2);
  });
});
