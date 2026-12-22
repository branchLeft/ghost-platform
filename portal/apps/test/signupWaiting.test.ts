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
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { OWNER_CREDENTIAL, startRig, TENANT_THREE, type Rig } from './ownerRequestsRig.js';

// An approval the API holds that the database holds back for now (here: the sign-up is not paid)
// is waiting, not written. Nothing of that sign-up may be freed while it waits: the expiry holds
// back on `waiting` as it does on `failed`. Shown red with the hold cut out, then green as shipped.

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

describe('an approval waiting for payment holds the expiry back', () => {
  it('frees nothing while an API-held approval for an unpaid sign-up is waiting', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    await linkTrial(fx, TENANT_THREE);
    const outcome = rig.mock.store.createRequest(TENANT_THREE, 'essentials', ESSENTIALS_CONSENT);
    if (outcome.kind !== 'recorded') throw new Error(`the mock refused a request: ${outcome.kind}`);
    rig.mock.store.approve(outcome.request.request_id, ADDRESS);
    const lines: string[] = [];
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(
        { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
        // The checked write: an unpaid sign-up is refused, so the approval waits.
        (approval) => owner.approveAndPlace(approval)
      ),
      createSignupLock(),
      (line) => lines.push(line)
    );
    expect(await expiry.run()).toEqual({
      freed: 0,
      heldBack: 0,
      skipped: 'approvals-unwritten',
    });
    expect(lines).toEqual(['SignupExpiry skipped: 1 approval(s) not yet written']);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await owner.approvalsOf(TENANT_THREE)).toHaveLength(0);
  });
});
