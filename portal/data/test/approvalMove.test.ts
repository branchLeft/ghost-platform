import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantNotPaidError, TenantTrialError } from '../src/approvalChecks.js';
import { InvalidApprovalError } from '../src/approvals.js';
import type * as ApprovalChecks from '../src/approvalChecks.js';
import type { EstateSettings } from '../src/estatePlacement.js';
import { OwnerDb } from '../src/owner/index.js';
import type { MoveApprovalInput } from '../src/owner/moveApproval.js';
import { account, moveApproval, tenantErasureRequest, tenantRegister } from '../src/schema.js';
import { ProspectDb } from '../src/prospect/index.js';
import { TenantDb, bindTenant } from '../src/tenant/index.js';
import {
  createFixture,
  linkTrial,
  rejection,
  rootMessage,
  seedApproval,
  signUpFromTrial,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from './helpers.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// The owner's approval is the promotion of the trial the customer came from, and it is written
// with the move it starts in one transaction: both are on record, or neither is. The customer is
// made by the product's own writers, so the link the rule reads is the database's own.

const ESTATE: EstateSettings = {
  hosts: ['move-host'],
  perHostLimit: 50,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'f'.repeat(64)}`,
  mediaMode: 'gateway',
};

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterAll(async () => {
  cleanupSabotageTmp();
  await fx.close();
});

/** One approval and the move it starts, as the console hands them over together. */
function approvalWithMove(tenantId: string, demoId: string, over: Partial<MoveApprovalInput> = {}) {
  const approvalId = randomUUID();
  const approval = {
    approvalId,
    tenantId,
    approvedAt: '2026-12-20T10:00:00.000Z',
    scopes: ['setup', 'web-address', 'first-deploy'],
  };
  const move: MoveApprovalInput = {
    approvalId,
    requestId: randomUUID(),
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date('2026-12-20T09:00:00Z'),
    consentWordingVersion: 'v1',
    approvedAt: new Date('2026-12-20T10:00:00Z'),
    expiresAt: new Date('2026-12-21T10:00:00Z'),
    signature: null,
    ...over,
  };
  return { approval, move };
}

const movesOf = (tenantId: string) =>
  fx.adminDb.select().from(moveApproval).where(eq(moveApproval.tenantId, tenantId));

const nothingRecorded = async (tenantId: string) => {
  expect(await owner.approvalsOf(tenantId)).toEqual([]);
  expect(await movesOf(tenantId)).toEqual([]);
  expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
};

describe('a customer who signed up from a trial', () => {
  it('is a REAL tenant whose own login reads the trial, and is approved, placed and moved together', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 1, 'from-trial');
    const tenant = new TenantDb(fx.tenant);
    expect(await tenant.ownKind(bindTenant(tenantId))).toBe('REAL');
    expect(await tenant.ownTrial(bindTenant(tenantId))).toBe(demoId);
    await owner.markPaid(tenantId, 'INV-1');
    // The customer's press holds the trial before the upgrade is asked for; the move needs that hold.
    await new TenantDb(fx.tenant).holdForUpgrade(bindTenant(tenantId));
    expect(await owner.approvalReadinessOf(tenantId, ESTATE, demoId)).toMatchObject({
      blockers: [],
    });

    const { approval, move } = approvalWithMove(tenantId, demoId);
    const result = await owner.approveAndPlace(approval, ESTATE, move);
    expect(result.placement?.host).toBe('move-host');
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    expect(await movesOf(tenantId)).toMatchObject([
      { approvalId: approval.approvalId, requestId: move.requestId, demoId, state: 'live' },
    ]);
    // The same click again changes nothing.
    expect(await owner.approveAndPlace(approval, ESTATE, move)).toEqual(result);
    expect(await movesOf(tenantId)).toHaveLength(1);
  });

  it('with no open hold the readiness names it before the API is asked, and an approval the API made is still recorded', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 1, 'no-hold-open');
    await owner.markPaid(tenantId, 'INV-6');
    expect(await owner.approvalReadinessOf(tenantId, ESTATE, demoId)).toMatchObject({
      blockers: ['no-open-hold'],
    });
    const { approval, move } = approvalWithMove(tenantId, demoId);
    await owner.approveAndPlace(approval, ESTATE, move);
    expect(await movesOf(tenantId)).toHaveLength(1);
  });

  // Rule of 0040 (M2): "a trial whose customer has asked for erasure is no longer kept
  // for an upgrade". The request can arrive after the readiness check, so the write checks again.
  it('refuses a move whose customer asked for erasure after the readiness check, and records nothing', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 2, 'erasure-races');
    await owner.markPaid(tenantId, 'INV-7');
    await new TenantDb(fx.tenant).holdForUpgrade(bindTenant(tenantId));
    // The erasure row alone, as a request made after the check: its own hold release is not run here.
    await fx.adminDb.insert(tenantErasureRequest).values({ tenantId });
    const { approval, move } = approvalWithMove(tenantId, demoId);
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(refused).toMatchObject({ refusal: 'erasure-open' });
    await nothingRecorded(tenantId);
    // Nor once the erasure is done, when the API's approval may be tried again: the sign-in is marked erased.
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
    const after = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(after).toMatchObject({ name: 'TenantSignInNotReadyError' });
    await nothingRecorded(tenantId);
  });

  it('gets the move of an approval that was on record without one', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 2, 'move-missing');
    await owner.markPaid(tenantId, 'INV-2');
    const { approval, move } = approvalWithMove(tenantId, demoId);
    await seedApproval(owner, approval);
    await owner.approveAndPlace(approval, ESTATE, move);
    expect(await movesOf(tenantId)).toHaveLength(1);
  });

  it('a move the table refuses takes the approval and the place back with it', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 3, 'move-refused');
    await owner.markPaid(tenantId, 'INV-3');
    // An expiry past the table's one day: only the database's own check stops this one.
    const { approval, move } = approvalWithMove(tenantId, demoId, {
      expiresAt: new Date('2026-12-25T10:00:00Z'),
    });
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(rootMessage(refused)).toContain('move_approval_window');
    await nothingRecorded(tenantId);

    // Red: with the move's refusal kept apart from the approval, the approval is left behind.
    const broken = await importSabotaged<{ OwnerDb: typeof OwnerDb }>(
      'owner/index.ts',
      '          await recordMoveApprovalIn(tx, move);\n',
      '          await tx.transaction((own) => recordMoveApprovalIn(own, move)).catch(() => undefined);\n'
    );
    await new broken.OwnerDb(fx.owner).approveAndPlace(approval, ESTATE, move);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    expect(await movesOf(tenantId)).toEqual([]);
  });

  it('is not approved on a request that names another trial', async () => {
    const { tenantId } = await signUpFromTrial(fx, 4, 'other-trial');
    const other = await signUpFromTrial(fx, 5, 'whose-trial');
    await owner.markPaid(tenantId, 'INV-4');
    expect(await owner.approvalReadinessOf(tenantId, ESTATE, other.demoId)).toMatchObject({
      blockers: ['other-trial'],
    });
    const { approval, move } = approvalWithMove(tenantId, other.demoId);
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(refused).toBeInstanceOf(TenantTrialError);
    expect((refused as TenantTrialError).reason).toBe('other-trial');
    await nothingRecorded(tenantId);
  });
});

describe('a tenant with no trial of its own', () => {
  it('REAL with no link: refused by name, paid or not, and nothing is recorded', async () => {
    const tenant = new TenantDb(fx.tenant);
    expect(await tenant.ownTrial(bindTenant(TENANT_A))).toBeNull();
    await owner.markPaid(TENANT_A, 'INV-5');
    expect((await owner.approvalReadinessOf(TENANT_A, ESTATE))?.blockers[0]).toBe('no-trial');
    const { approval, move } = approvalWithMove(TENANT_A, randomUUID());
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect((refused as TenantTrialError).reason).toBe('no-trial');
    await nothingRecorded(TENANT_A);
  });

  it('an operator-registered demo slot: refused by name, even with a trial on its row', async () => {
    const demoId = await linkTrial(fx, TENANT_B);
    expect(await new TenantDb(fx.tenant).ownTrial(bindTenant(TENANT_B))).toBeNull();
    expect((await owner.approvalReadinessOf(TENANT_B, ESTATE, demoId))?.blockers).toEqual([
      'no-trial',
    ]);
    const { approval, move } = approvalWithMove(TENANT_B, demoId);
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(refused).toBeInstanceOf(TenantTrialError);
    await nothingRecorded(TENANT_B);
  });
});

describe('a paid sign-up that made no trial', () => {
  /** A sign-up made by the product's own writer with no trial to link: its register row names none. */
  async function signUpWithoutTrial(name: string): Promise<string> {
    await new ProspectDb(fx.prospect).signUp(`subject-${randomUUID()}`, name);
    const [row] = await fx.adminDb
      .select({ tenantId: tenantRegister.tenantId, demoId: tenantRegister.demoId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantName, name));
    if (row === undefined || row.demoId !== null) {
      throw new Error('the sign-up was not made without a trial');
    }
    return row.tenantId;
  }

  const approvalOf = (tenantId: string) => ({
    approvalId: randomUUID(),
    tenantId,
    approvedAt: '2026-12-30T10:00:00.000Z',
    scopes: ['setup', 'web-address', 'first-deploy'],
  });

  it('is approved and placed once it has paid, and the readiness lists no blocker', async () => {
    const tenantId = await signUpWithoutTrial('no-trial-paid');
    await owner.markPaid(tenantId, 'INV-20');
    expect(await owner.approvalReadinessOf(tenantId, ESTATE)).toMatchObject({
      blockers: [],
      signIn: 'ready',
    });
    const result = await owner.approveAndPlace(approvalOf(tenantId), ESTATE);
    expect(result.placement?.host).toBe('move-host');
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    expect(await movesOf(tenantId)).toEqual([]);
  });

  it('is refused for payment while unpaid, and records and places nothing', async () => {
    const tenantId = await signUpWithoutTrial('no-trial-unpaid');
    await expect(owner.approveAndPlace(approvalOf(tenantId), ESTATE)).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await nothingRecorded(tenantId);
  });

  it('is refused when its account holds no sign-up key, even when paid', async () => {
    const tenantId = await signUpWithoutTrial('no-trial-no-key');
    const [row] = await fx.adminDb
      .select({ accountId: tenantRegister.accountId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantId, tenantId));
    await fx.adminDb
      .update(account)
      .set({ signupKey: null })
      .where(eq(account.accountId, row?.accountId ?? ''));
    await owner.markPaid(tenantId, 'INV-21');
    const refused = await rejection(owner.approveAndPlace(approvalOf(tenantId), ESTATE));
    expect(refused).toBeInstanceOf(TenantTrialError);
    expect((refused as TenantTrialError).reason).toBe('no-trial');
    await nothingRecorded(tenantId);
  });

  it('is refused a move that names a trial, and the readiness names the trial as not its own', async () => {
    const tenantId = await signUpWithoutTrial('no-trial-move');
    await owner.markPaid(tenantId, 'INV-22');
    const named = randomUUID();
    expect(await owner.approvalReadinessOf(tenantId, ESTATE, named)).toMatchObject({
      blockers: ['other-trial'],
    });
    const { approval, move } = approvalWithMove(tenantId, named);
    const refused = await rejection(owner.approveAndPlace(approval, ESTATE, move));
    expect(refused).toBeInstanceOf(TenantTrialError);
    expect((refused as TenantTrialError).reason).toBe('other-trial');
    await nothingRecorded(tenantId);
  });
});

describe('sabotage: the trial rule', () => {
  it('RED: without it a paid, named tenant with no trial passes every check; GREEN: it is refused', async () => {
    const broken = await importSabotaged<typeof ApprovalChecks>(
      'approvalChecks.ts',
      "  if (tenant.demoId === null) {\n    if (tenant.unlinkedTrialOpen === true) failed.push('trial-not-ended');\n    else if (!isPaidSignUp(tenant)) failed.push('no-trial');\n  }\n",
      ''
    );
    const real = await import('../src/approvalChecks.js');
    const tenant = {
      tenantName: 'site',
      zitadelOrgId: 'org-1',
      slot: null,
      signupKey: null,
      demoId: null,
    };
    expect(broken.failedChecks(tenant, 'paid')).toEqual([]);
    expect(real.failedChecks(tenant, 'paid')).toEqual(['no-trial']);
  });

  it('RED: without the unlinked-trial clause a paid sign-up with an open, unlinked trial passes; GREEN: it is refused', async () => {
    const broken = await importSabotaged<typeof ApprovalChecks>(
      'approvalChecks.ts',
      "    if (tenant.unlinkedTrialOpen === true) failed.push('trial-not-ended');\n    else ",
      '    '
    );
    const real = await import('../src/approvalChecks.js');
    const tenant = {
      tenantName: 'site',
      zitadelOrgId: 'pending:' + 'ab'.repeat(32),
      slot: null,
      signupKey: 'ab'.repeat(32),
      demoId: null,
      unlinkedTrialOpen: true,
    };
    expect(broken.failedChecks(tenant, 'paid')).toEqual([]);
    expect(real.failedChecks(tenant, 'paid')).toEqual(['trial-not-ended']);
  });
});

describe('the move given with an approval', () => {
  it('is refused when it is of another approval or tenant, or the approval is a departure', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, 0, 'wrong-move');
    await owner.markPaid(tenantId, 'INV-6');
    const { approval, move } = approvalWithMove(tenantId, demoId);
    for (const [given, moved] of [
      [approval, { ...move, approvalId: randomUUID() }],
      [approval, { ...move, tenantId: TENANT_A }],
      [{ ...approval, scopes: ['departure'] }, move],
    ] as const) {
      const refused = await rejection(owner.approveAndPlace(given, ESTATE, moved));
      expect(refused).toBeInstanceOf(InvalidApprovalError);
    }
    await nothingRecorded(tenantId);
  });
});
