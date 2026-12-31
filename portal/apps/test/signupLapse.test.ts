import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, TenantNotRegisteredError } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  makeLapsedSignup,
  registerHolds,
  seedApproval,
  TENANT_A,
  type Fixture,
} from '../../data/test/helpers.js';
import * as reconcileModule from '../src/console/approvalReconcile.js';
import {
  createApprovalReconciler,
  type ApprovalReconciler,
} from '../src/console/approvalReconcile.js';
import {
  createBillingScreen,
  NOT_REGISTERED_PATH,
  STATE_PATH,
} from '../src/console/billingScreen.js';
import {
  APPROVE_PATH,
  createRequestsScreen,
  SIGNUP_LAPSED_PATH,
  type RecordApproval,
} from '../src/console/requestsScreen.js';
import * as expiryModule from '../src/console/signupExpiry.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import * as lockModule from '../src/console/signupLock.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';
import {
  OWNER_CREDENTIAL,
  startRig,
  TENANT_ONE,
  TENANT_THREE,
  type Rig,
} from './ownerRequestsRig.js';
import { OWNER_ORG } from './idp.js';

// An abandoned sign-up frees its name after 30 days (portal/data, migration 0030). The database
// function sees only the approvals the database holds, so this side owes it three things, held
// here against a real database and the provisioning mock: no customer with an approval at the API is
// freed, whether or not it is written, and none is freed while one is being sent; the queue never offers a sign-up that
// lapsed and an approval for one is refused before the API is asked; and an approval or a payment
// that still turns up for a freed sign-up is reported by name and never retried or dropped.
// Each is shown red with its one rule cut out, then green as shipped.

/** A sign-up that nobody approved, at the API or in the database. */
const UNAPPROVED = '55555555-5555-4555-8555-555555555555';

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

/** Asks the mock for an essentials request for `tenantId` and returns its id. */
function requestFor(tenantId: string): string {
  const outcome = rig!.mock.store.createRequest(tenantId, 'essentials', ESSENTIALS_CONSENT);
  if (outcome.kind !== 'recorded') throw new Error(`the mock refused a request: ${outcome.kind}`);
  return outcome.request.request_id;
}

/** The API approves it, with no write to the database: the approval only the API holds. */
function approvedInApiOnly(tenantId: string): void {
  rig!.mock.store.approve(requestFor(tenantId), ADDRESS);
}

const provisioning = () => ({ baseUrl: rig!.api.baseUrl, ownerCredential: OWNER_CREDENTIAL });

/** A writer whose first call waits to be released; every call after it writes for real. */
function holdingFirst(write: RecordApproval): {
  readonly write: RecordApproval;
  readonly reached: Promise<void>;
  release(): void;
} {
  let calls = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return {
    write: async (approval) => {
      calls += 1;
      if (calls === 1) {
        reach();
        await released;
      }
      return write(approval);
    },
    reached,
    release,
  };
}

// The ledger row the API's approval becomes, seeded without the approval checks: these tests are
// about the expiry, not the checks (those are held in ownerApprovalChecks*.test.ts). The seed comes
// from the data source, so a missing register row arrives as that source's own error class; it is
// given back as the owner entry's class, the one the console tells apart.
const realWrite: RecordApproval = async (approval) => {
  try {
    await seedApproval(owner, approval);
    return { inserted: true };
  } catch (error) {
    if (error instanceof Error && error.name === 'TenantNotRegisteredError') {
      throw new TenantNotRegisteredError();
    }
    throw error;
  }
};
/** The same reconciler with its list of approved tenants emptied. */
const withoutTenants = (reconciler: ApprovalReconciler): ApprovalReconciler => ({
  run: async () => ({ ...(await reconciler.run()), tenants: [] }),
  fresh: async () => ({ ...(await reconciler.fresh()), tenants: [] }),
});
const NEVER_WRITES: RecordApproval = () => Promise.reject(new Error('the connection was lost'));

type ExpiryModule = typeof expiryModule;
type ReconcileModule = typeof reconcileModule;
type LockModule = typeof lockModule;
const STILL_APPROVED = async (): Promise<number> => (await owner.approvalsOf(TENANT_THREE)).length;

describe('nothing is freed while an approval the API holds is not in the database', () => {
  it('writes the approval first, then frees nothing of that sign-up', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    expect(await STILL_APPROVED()).toBe(0);
    const lines: string[] = [];
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), realWrite),
      createSignupLock(),
      (line) => lines.push(line)
    );
    expect(await expiry.run()).toEqual({ freed: 0, heldBack: 0 });
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await STILL_APPROVED()).toBe(1);
  });

  it('RED: with the reconcile left out of the tick the approved customer is freed, GREEN: as shipped it is kept', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    const mutant = await importSabotaged<ExpiryModule>(
      'expiry-no-reconcile',
      'reconciled = await reconciler.fresh();',
      'reconciled = { seen: 0, recorded: 0, failed: 0, missing: 0, tenants: [] };',
      'console/signupExpiry.ts'
    );
    const red = await mutant
      .createSignupExpiry(
        owner,
        createApprovalReconciler(provisioning(), realWrite),
        createSignupLock(),
        () => undefined
      )
      .run();
    expect(red.freed).toBe(1);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
    expect(rig.mock.store.listRequests('approved')).toHaveLength(1);
  });

  it('keeps the customer of an unwritten approval, frees the others, and the next tick tries it again', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    await makeLapsedSignup(fx, UNAPPROVED, '45 days');
    approvedInApiOnly(TENANT_THREE);
    let failing = true;
    const lines: string[] = [];
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), (approval) =>
        failing ? NEVER_WRITES(approval) : realWrite(approval)
      ),
      createSignupLock(),
      (line) => lines.push(line)
    );
    expect(await expiry.run()).toEqual({ freed: 1, heldBack: 0 });
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await registerHolds(fx, UNAPPROVED)).toBe(false);
    expect(lines).toEqual([
      'SignupExpiry kept the customers of 1 unwritten approval(s)',
      'SignupExpiry freed 1, held back 0',
    ]);
    failing = false;
    expect(await expiry.run()).toEqual({ freed: 0, heldBack: 0 });
    expect(await STILL_APPROVED()).toBe(1);
  });

  it('RED: with the list emptied, the customer of an unwritten approval is freed; GREEN: as shipped it is kept', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    const reading = createApprovalReconciler(provisioning(), NEVER_WRITES);
    const tick = (reconciler: ApprovalReconciler) =>
      createSignupExpiry(owner, reconciler, createSignupLock(), () => undefined).run();
    expect((await tick(reading)).freed).toBe(0);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    const red = await tick(withoutTenants(reading));
    expect(red.freed).toBe(1);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
  });

  it('frees nothing on a tick where the API cannot be read', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    const unreachable = { baseUrl: 'http://127.0.0.1:9', ownerCredential: OWNER_CREDENTIAL };
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(unreachable, realWrite),
      createSignupLock(),
      () => undefined
    );
    expect(await expiry.run()).toEqual({ freed: 0, heldBack: 0, skipped: 'approvals-unreadable' });
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
  });

  it('RED: with the unreadable check cut out the approved customer is freed', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_THREE);
    const mutant = await importSabotaged<ExpiryModule>(
      'expiry-no-unreadable-check',
      "return { freed: 0, heldBack: 0, skipped: 'approvals-unreadable' };",
      'reconciled = { seen: 0, recorded: 0, failed: 0, missing: 0, tenants: [] };',
      'console/signupExpiry.ts'
    );
    const unreachable = { baseUrl: 'http://127.0.0.1:9', ownerCredential: OWNER_CREDENTIAL };
    const red = await mutant
      .createSignupExpiry(
        owner,
        createApprovalReconciler(unreachable, realWrite),
        createSignupLock(),
        () => undefined
      )
      .run();
    expect(red.freed).toBe(1);
  });

  it('is not misled by a pass that began before the approval was given', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    // One approval waiting to be written holds a pass open after it has read the API's list.
    approvedInApiOnly(TENANT_ONE);
    const held = holdingFirst(realWrite);
    const reconciler = createApprovalReconciler(provisioning(), held.write);
    const earlier = reconciler.run();
    await held.reached;
    // The approval the tick must not miss is given only now, after that list was read.
    approvedInApiOnly(TENANT_THREE);
    const tick = createSignupExpiry(owner, reconciler, createSignupLock(), () => undefined).run();
    held.release();
    await earlier;
    expect(await tick).toEqual({ freed: 0, heldBack: 0 });
    expect(await registerHolds(fx, TENANT_THREE)).toBe(true);
    expect(await STILL_APPROVED()).toBe(1);
  });

  it('RED: a tick that joins the earlier pass frees the customer approved after it read the list', async () => {
    rig = await startRig({ registered: [TENANT_A] });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_ONE);
    const joining = await importSabotaged<ReconcileModule>(
      'reconcile-fresh-joins',
      'while (running !== undefined) await running.catch(() => undefined);',
      '',
      'console/approvalReconcile.ts'
    );
    const held = holdingFirst(realWrite);
    const reconciler = joining.createApprovalReconciler(provisioning(), held.write);
    const earlier = reconciler.run();
    await held.reached;
    approvedInApiOnly(TENANT_THREE);
    const tick = createSignupExpiry(owner, reconciler, createSignupLock(), () => undefined).run();
    held.release();
    await earlier;
    expect((await tick).freed).toBe(1);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
    expect(rig.mock.store.listRequests('approved').length).toBeGreaterThan(1);
  });
});

describe('an approval given while the tick runs is covered', () => {
  /**
   * The tick is reading and writing approvals (held open) when the owner clicks Approve on a
   * sign-up the tick is about to free, and the database write of that click is lost.
   */
  async function approveDuringTick(lock: ReturnType<typeof createSignupLock>): Promise<{
    readonly approveSentToApi: number;
    readonly location: string | null;
    readonly freed: number;
  }> {
    rig = await startRig({
      registered: [TENANT_A],
      registeredAmong: (ids) => owner.registeredAmong(ids),
      recordApproval: NEVER_WRITES,
      signupLock: lock,
    });
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    approvedInApiOnly(TENANT_ONE);
    const waitingFor = requestFor(TENANT_THREE);
    const held = holdingFirst(realWrite);
    const tick = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), held.write),
      lock,
      () => undefined
    ).run();
    await held.reached;
    const browser = await rig.ownerBrowser();
    const clicked = rig.post(browser, '/requests/approve', { request_id: waitingFor });
    // Give the click every chance to reach the API while the tick is still deciding.
    await new Promise((resolve) => setTimeout(resolve, 400));
    held.release();
    const outcome = await tick;
    const reply = await clicked;
    return {
      approveSentToApi: rig.approveCalls.length,
      location: reply.location,
      freed: outcome.freed,
    };
  }

  it('waits for the tick, then finds the sign-up gone and is refused before the API is asked', async () => {
    const result = await approveDuringTick(createSignupLock());
    expect(result).toEqual({ approveSentToApi: 1, location: SIGNUP_LAPSED_PATH, freed: 1 });
    // The one call the API saw is the setup approval of the other tenant, never the lapsed one.
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(1);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
  });

  it('RED: with the lock cut out the click reaches the API and the sign-up is freed anyway', async () => {
    const unlocked = await importSabotaged<LockModule>(
      'lock-not-exclusive',
      'const result = tail.then(work, work);',
      'const result = work();',
      'console/signupLock.ts'
    );
    const result = await approveDuringTick(unlocked.createSignupLock());
    expect(result.freed).toBe(1);
    expect(result.approveSentToApi).toBe(2);
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(2);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
  });
});

describe('the approval screen never offers a sign-up that lapsed', () => {
  it('leaves it out of the queue, says how many, and refuses an approval before the API is asked', async () => {
    rig = await startRig({ registered: [TENANT_A], lapsed: [TENANT_THREE] });
    const lapsed = requestFor(TENANT_THREE);
    const kept = requestFor(TENANT_ONE);
    const browser = await rig.ownerBrowser();
    const queue = await browser.request('/requests');
    expect(queue.body).toContain(kept);
    expect(queue.body).not.toContain(lapsed);
    expect(queue.body).toContain('Left off because the sign-up lapsed: 1');
    const reply = await rig.post(browser, '/requests/approve', { request_id: lapsed });
    expect(reply.location).toBe(SIGNUP_LAPSED_PATH);
    expect(rig.approveCalls).toEqual([]);
    const page = await browser.request(SIGNUP_LAPSED_PATH);
    expect(page.body).toContain('REQUEST_SIGNUP_LAPSED');
    // A request whose tenant the register holds is still approved as before.
    const ok = await rig.post(browser, '/requests/approve', { request_id: kept });
    expect(ok.location).toBe('/requests');
    expect(rig.approveCalls).toEqual([kept]);
  });

  async function screenWith(mutated?: typeof createRequestsScreen) {
    rig = await startRig({ registered: [TENANT_A] });
    const lapsed = requestFor(TENANT_THREE);
    const screen = (mutated ?? createRequestsScreen)(
      provisioning(),
      OWNER_ORG,
      () => Promise.resolve(ADDRESS),
      undefined,
      (ids) => Promise.resolve(new Set(ids.filter((id) => id !== TENANT_THREE)))
    );
    return { screen, lapsed };
  }

  const identity = { orgId: OWNER_ORG } as Parameters<
    ReturnType<typeof createRequestsScreen>['actions'][string]
  >[1];

  it('RED: with the approve guard cut out the approval is sent for the lapsed sign-up', async () => {
    const { createRequestsScreen: mutant } = await importSabotaged<{
      createRequestsScreen: typeof createRequestsScreen;
    }>(
      'requests-no-guard',
      '!(await registeredAmong([waiting.tenant_id])).has(waiting.tenant_id)',
      'false as boolean',
      'console/requestsScreen.ts'
    );
    const { screen, lapsed } = await screenWith(mutant);
    const path = await screen.actions[APPROVE_PATH]!(
      true,
      identity,
      new URLSearchParams({ request_id: lapsed })
    );
    expect(path).toBe('/requests');
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(1);
  });

  it('GREEN: as shipped the same call is refused and the API is not asked', async () => {
    const { screen, lapsed } = await screenWith();
    const path = await screen.actions[APPROVE_PATH]!(
      true,
      identity,
      new URLSearchParams({ request_id: lapsed })
    );
    expect(path).toBe(SIGNUP_LAPSED_PATH);
    expect(rig!.mock.store.listRequests('approved')).toHaveLength(0);
  });

  it('RED: with the queue filter cut out the lapsed sign-up is offered', async () => {
    const { createRequestsScreen: mutant } = await importSabotaged<{
      createRequestsScreen: typeof createRequestsScreen;
    }>(
      'requests-no-filter',
      'held === undefined ? listed : listed.filter((request) => held.has(request.tenant_id));',
      'listed;',
      'console/requestsScreen.ts'
    );
    const { screen, lapsed } = await screenWith(mutant);
    const page = await screen.pages['/requests']!(true, identity);
    expect(page).toContain(lapsed);
  });
});

describe('an approval for a sign-up that is not there is reported once, kept, and written when the row appears', () => {
  /** The tenants the API's two approvals name: on every pass, whatever became of each. */
  const NAMED = [TENANT_THREE, TENANT_ONE];

  async function twoApprovals(): Promise<void> {
    rig = await startRig({ registered: [TENANT_A] });
    approvedInApiOnly(TENANT_THREE); // no register row yet
    approvedInApiOnly(TENANT_ONE); // an ordinary one, behind it
  }

  function counting(module: ReconcileModule = reconcileModule) {
    const writes: string[] = [];
    const faults: string[] = [];
    const reconciler = module.createApprovalReconciler(
      provisioning(),
      (approval) => {
        writes.push(approval.tenantId);
        return realWrite(approval);
      },
      (line) => faults.push(line)
    );
    const forThree = () => writes.filter((tenant) => tenant === TENANT_THREE).length;
    return { reconciler, faults, forThree };
  }

  it('names the fault once, goes on with the others, tries it again each pass, and reports the write once', async () => {
    await twoApprovals();
    const { reconciler, faults, forThree } = counting();
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 1,
      failed: 0,
      missing: 1,
      tenants: NAMED,
    });
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/^ApprovalReconcile fault: approval [0-9a-f-]{36} names a tenant/);
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 0,
      failed: 0,
      missing: 1,
      tenants: NAMED,
    });
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 0,
      failed: 0,
      missing: 1,
      tenants: NAMED,
    });
    expect(faults).toHaveLength(1);
    expect(forThree()).toBe(3);
    // The register row appears later: the approval is written, and that is said once.
    await makeLapsedSignup(fx, TENANT_THREE, '1 day');
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 1,
      failed: 0,
      missing: 0,
      tenants: NAMED,
    });
    expect(await STILL_APPROVED()).toBe(1);
    expect(faults).toHaveLength(2);
    expect(faults[1]).toMatch(/^ApprovalReconcile recovered: approval [0-9a-f-]{36} is written/);
    expect(await reconciler.run()).toEqual({
      seen: 2,
      recorded: 0,
      failed: 0,
      missing: 0,
      tenants: NAMED,
    });
    expect(faults).toHaveLength(2);
  });

  it('RED: dropped after the first report, the approval is never written when the row appears', async () => {
    await twoApprovals();
    const mutant = await importSabotaged<ReconcileModule>(
      'reconcile-drops-missing',
      'if (written.has(approval.approval_id) || refusedIds.has(approval.approval_id)) continue;',
      'if (written.has(approval.approval_id) || refusedIds.has(approval.approval_id) || reported.has(approval.approval_id)) continue;',
      'console/approvalReconcile.ts'
    );
    const { reconciler, forThree } = counting(mutant);
    await reconciler.run();
    await reconciler.run();
    expect(forThree()).toBe(1);
    await makeLapsedSignup(fx, TENANT_THREE, '1 day');
    await reconciler.run();
    expect(await STILL_APPROVED()).toBe(0);
  });

  it('RED: reported at every pass, the fault would be repeated while nothing changes', async () => {
    await twoApprovals();
    const mutant = await importSabotaged<ReconcileModule>(
      'reconcile-reports-every-pass',
      'if (reported.get(approvalId) === what) return;',
      '',
      'console/approvalReconcile.ts'
    );
    const { reconciler, faults } = counting(mutant);
    await reconciler.run();
    await reconciler.run();
    await reconciler.run();
    expect(faults).toHaveLength(3);
  });

  it('does not make the expiry wait: with no row there is nothing for it to free', async () => {
    await twoApprovals();
    await makeLapsedSignup(fx, UNAPPROVED, '45 days');
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), realWrite),
      createSignupLock(),
      () => undefined
    );
    expect(await expiry.run()).toEqual({ freed: 1, heldBack: 0 });
  });

  it('nor does an approval that fails for a reason with no name: it is reported once, and the log counts it every tick', async () => {
    await twoApprovals();
    await makeLapsedSignup(fx, UNAPPROVED, '45 days');
    const lines: string[] = [];
    const faults: string[] = [];
    const expiry = createSignupExpiry(
      owner,
      createApprovalReconciler(provisioning(), NEVER_WRITES, (line) => faults.push(line)),
      createSignupLock(),
      (line) => lines.push(line)
    );
    expect(await expiry.run()).toEqual({ freed: 1, heldBack: 0 });
    expect(await registerHolds(fx, UNAPPROVED)).toBe(false);
    expect(await expiry.run()).toEqual({ freed: 0, heldBack: 0 });
    expect(lines).toEqual([
      'SignupExpiry kept the customers of 2 unwritten approval(s)',
      'SignupExpiry freed 1, held back 0',
      'SignupExpiry kept the customers of 2 unwritten approval(s)',
    ]);
    expect(faults).toHaveLength(2);
    for (const fault of faults) {
      expect(fault).toMatch(
        /^ApprovalReconcile fault: approval [0-9a-f-]{36} could not be written$/
      );
    }
  });

  it('RED: with an unwritten approval stopping the tick, every other customer waits', async () => {
    await twoApprovals();
    await makeLapsedSignup(fx, UNAPPROVED, '45 days');
    const mutant = await importSabotaged<ExpiryModule>(
      'expiry-stops-on-unwritten',
      'if (reconciled.failed > 0) {',
      'if (reconciled.failed > 0) {\n        if (reconciled.failed > 0) return { freed: 0, heldBack: 0 };',
      'console/signupExpiry.ts'
    );
    const reading = createApprovalReconciler(provisioning(), NEVER_WRITES);
    await mutant.createSignupExpiry(owner, reading, createSignupLock(), () => undefined).run();
    expect(await registerHolds(fx, UNAPPROVED)).toBe(true);
  });
});

describe('a payment recorded after a sign-up was freed is reported', () => {
  async function pay(
    build: typeof createBillingScreen
  ): Promise<{ path: string; faults: string[] }> {
    await makeLapsedSignup(fx, TENANT_THREE, '45 days');
    expect(await owner.expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    const faults: string[] = [];
    const screen = build(owner, OWNER_ORG, (line) => faults.push(line));
    const path = await screen.actions[STATE_PATH]!(
      true,
      { orgId: OWNER_ORG } as Parameters<(typeof screen.actions)[string]>[1],
      new URLSearchParams({ tenant_id: TENANT_THREE, state: 'paid' })
    );
    return { path, faults };
  }

  it('lands on a page that says so by name, and is logged as a fault', async () => {
    const { path, faults } = await pay(createBillingScreen);
    expect(path).toBe(NOT_REGISTERED_PATH);
    expect(faults).toEqual([
      'BillingFault: a billing change named a tenant the register does not hold',
    ]);
    expect(await registerHolds(fx, TENANT_THREE)).toBe(false);
    expect(await owner.billingOf(TENANT_THREE)).toBeNull();
  });

  it('RED: with the report cut out the payment is turned away without a word', async () => {
    const { createBillingScreen: mutant } = await importSabotaged<{
      createBillingScreen: typeof createBillingScreen;
    }>(
      'billing-silent',
      "onFault('BillingFault: a billing change named a tenant the register does not hold');",
      '',
      'console/billingScreen.ts'
    );
    const { faults } = await pay(mutant);
    expect(faults).toEqual([]);
  });
});
