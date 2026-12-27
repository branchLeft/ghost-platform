import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  linkTrial,
  makeLapsedSignup,
  registerHolds,
  TENANT_A,
  type Fixture,
} from '../../data/test/helpers.js';
import {
  createApprovalReconciler,
  type ApprovalReconciler,
} from '../src/console/approvalReconcile.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { OWNER_CREDENTIAL, startRig, TENANT_THREE, type Rig } from './ownerRequestsRig.js';

// An approval the API holds that the database holds back for now (here: the sign-up is not paid)
// is waiting, not written. Nothing of that sign-up may be freed while it waits, and it may not
// hold back anybody else's: the tick hands the database the tenants the API names, and it keeps
// exactly those. Shown red with the list emptied, then green as shipped.

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
});

const ADDRESS = 'someone@example.test';

/** A second sign-up, that nobody approved. */
const OTHER = '44444444-4444-4444-8444-444444444444';

/** Two old sign-ups, one of them approved at the API and unpaid, and a reconciler over them. */
async function oneWaiting(): Promise<ApprovalReconciler> {
  rig = await startRig({ registered: [TENANT_A] });
  await makeLapsedSignup(fx, TENANT_THREE, '45 days');
  await makeLapsedSignup(fx, OTHER, '45 days');
  await linkTrial(fx, TENANT_THREE);
  const outcome = rig.mock.store.createRequest(TENANT_THREE, 'essentials', ESSENTIALS_CONSENT);
  if (outcome.kind !== 'recorded') throw new Error(`the mock refused a request: ${outcome.kind}`);
  rig.mock.store.approve(outcome.request.request_id, ADDRESS);
  return createApprovalReconciler(
    { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
    // The checked write: an unpaid sign-up is refused, so the approval waits.
    (approval) => owner.approveAndPlace(approval)
  );
}

describe('an approval waiting for payment protects its own sign-up and nobody else’s', () => {
  it('keeps the approved, unpaid sign-up and lets the other go in the same tick', async () => {
    const reconciler = await oneWaiting();
    const lines: string[] = [];
    const expiry = createSignupExpiry(owner, reconciler, createSignupLock(), (line) =>
      lines.push(line)
    );
    expect(await expiry.run()).toEqual({ freed: 1, heldBack: 0 });
    expect(lines).toEqual(['SignupExpiry freed 1, held back 0']);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await registerHolds(fx, OTHER)).toBe(false);
    expect(await owner.approvalsOf(TENANT_THREE)).toHaveLength(0);
  });

  it('RED: with the list emptied the approved customer is freed as well', async () => {
    const real = await oneWaiting();
    const emptied: ApprovalReconciler = {
      run: () => real.run(),
      fresh: async () => ({ ...(await real.fresh()), tenants: [] }),
    };
    const red = await createSignupExpiry(owner, emptied, createSignupLock(), () => undefined).run();
    expect(red.freed).toBe(2);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
  });
});
