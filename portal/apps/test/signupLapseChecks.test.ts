import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  makeLapsedSignup,
  registerHolds,
  seedApproval,
  TENANT_A,
  type Fixture,
} from '../../data/test/helpers.js';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import {
  approvalRecorder,
  createRequestsScreen,
  PAY_AND_APPROVE_PATH,
  SIGNUP_LAPSED_PATH,
} from '../src/console/requestsScreen.js';
import * as expiryModule from '../src/console/signupExpiry.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { OWNER_ORG } from './idp.js';
import {
  OWNER_CREDENTIAL,
  startRig,
  TENANT_ONE,
  TENANT_THREE,
  type Rig,
} from './ownerRequestsRig.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The sign-up expiry (a sign-up nobody approved or paid for is freed after 30 days) and the
// approval checks (no approval is recorded for an unpaid tenant) each have their own guards. These
// hold the two together against a real database and the provisioning mock: one way to record an
// approval, the checks' refusals before it is recorded, the expiry's write-first order, lock and
// paid recheck around it. Each is shown red with one guard cut out, then green as shipped.

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

beforeAll(clearMutants);
afterAll(clearMutants);
beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
  clearMutants();
});

const ADDRESS = 'someone@example.test';
const provisioning = () => ({ baseUrl: rig!.api.baseUrl, ownerCredential: OWNER_CREDENTIAL });
const identity = { orgId: OWNER_ORG } as Parameters<
  ReturnType<typeof createRequestsScreen>['actions'][string]
>[1];

/** The console's own writer: the only way an approval is recorded, held to the checks. */
const consoleWrite = approvalRecorder(
  { approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate) },
  undefined
);

function requestFor(tenantId: string): string {
  const outcome = rig!.mock.store.createRequest(tenantId, 'essentials');
  if (outcome.kind !== 'recorded') throw new Error(`the mock refused a request: ${outcome.kind}`);
  return outcome.request.request_id;
}

/** The API approves it, with no write to the database: the approval only the API holds. */
function approvedInApiOnly(tenantId: string): void {
  rig!.mock.store.approve(requestFor(tenantId), ADDRESS);
}

type ExpiryModule = typeof expiryModule;

describe('an approval the checks hold back still keeps its sign-up from being freed', () => {
  async function tickWith(create: ExpiryModule['createSignupExpiry']) {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    const lines: string[] = [];
    const outcome = await create(
      owner,
      createApprovalReconciler(provisioning(), consoleWrite),
      createSignupLock(),
      (line) => lines.push(line)
    ).run();
    return { outcome, lines };
  }

  it('GREEN: the API holds an approval the database refused as unpaid, so nothing is freed', async () => {
    const { outcome, lines } = await tickWith(createSignupExpiry);
    expect(outcome).toEqual({ freed: 0, heldBack: 0, skipped: 'approvals-unwritten' });
    expect(lines).toEqual(['SignupExpiry skipped: 1 approval(s) not yet written']);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await owner.approvalsOf(TENANT_THREE)).toHaveLength(0);
  });

  it('RED: with held-back approvals not counted, the approved customer is freed', async () => {
    const mutant = await importSabotaged<ExpiryModule>(
      'expiry-waiting-not-counted',
      'Object.values(reconciled.waiting ?? {}).reduce((sum, count) => sum + count, 0);',
      '0;',
      'console/signupExpiry.ts'
    );
    const { outcome } = await tickWith(mutant.createSignupExpiry);
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
  });
});

describe('Pay and approve on a sign-up the tick is deciding on', () => {
  /** The tick is held open mid-pass while the owner clicks Pay and approve on the lapsing sign-up. */
  async function clickDuringTick(make: typeof createRequestsScreen) {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_ONE);
    const waitingFor = requestFor(TENANT_THREE);
    const lock = createSignupLock();
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const tick = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), async (approval) => {
        calls += 1;
        if (calls === 1) {
          reach();
          await released;
        }
        // The tick's own writes go in as the ledger holds them; only the click is held to the checks.
        return seedApproval(owner, approval);
      }),
      lock,
      () => undefined
    ).run();
    await reached;
    const screen = make(
      provisioning(),
      OWNER_ORG,
      () => Promise.resolve(ADDRESS),
      consoleWrite,
      {
        readinessOf: (tenantId) => owner.approvalReadinessOf(tenantId),
        markPaid: (tenantId, reference) => owner.markPaid(tenantId, reference),
      },
      (ids) => owner.registeredAmong(ids),
      lock
    );
    const clicked = screen.actions[PAY_AND_APPROVE_PATH]!(
      true,
      identity,
      new URLSearchParams({ request_id: waitingFor, reference: 'INV-1' })
    );
    // Give the click every chance to get ahead of the tick while it is still deciding.
    await new Promise((resolve) => setTimeout(resolve, 400));
    release();
    const outcome = await tick;
    return { outcome, path: await clicked };
  }

  it('GREEN: the click waits for the tick, finds the sign-up gone and asks nothing of the API', async () => {
    const { outcome, path } = await clickDuringTick(createRequestsScreen);
    expect(outcome).toMatchObject({ freed: 1 });
    expect(path).toBe(SIGNUP_LAPSED_PATH);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(1);
  });

  it('RED: with the click outside the lock it pays and approves while the tick is deciding', async () => {
    const { createRequestsScreen: mutant } = await importSabotaged<{
      createRequestsScreen: typeof createRequestsScreen;
    }>(
      'pay-and-approve-unlocked',
      "return exclusive(() => approve(form.get('request_id') ?? '', reference));",
      "return approve(form.get('request_id') ?? '', reference);",
      'console/requestsScreen.ts'
    );
    const { outcome, path } = await clickDuringTick(mutant);
    expect(outcome).toMatchObject({ freed: 0 });
    expect(path).toBe('/requests');
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(2);
  });
});
