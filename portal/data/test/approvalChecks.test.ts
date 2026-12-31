import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TenantNameMissingError,
  TenantNotPaidError,
  TenantSignInNotReadyError,
  TenantTrialError,
  failedChecks,
  isPaidSignUp,
  signInOf,
  signInRefusalOf,
} from '../src/approvalChecks.js';
import { isPendingOrganisation } from '../src/signup.js';
import type { EstateSettings } from '../src/estatePlacement.js';
import { OwnerDb } from '../src/owner/index.js';
import { TenantNotBillableError } from '../src/billing.js';
import { randomUUID } from 'node:crypto';
import { ProspectDb } from '../src/prospect/index.js';
import { account, tenantRegister } from '../src/schema.js';
import {
  createFixture,
  linkTrial,
  seedApproval,
  TENANT_B,
  trialRequest,
  type Fixture,
} from './helpers.js';

// What the owner's approval needs of a real tenant before it is recorded: it has paid, and its
// identity organisation is a real id or a well-formed placeholder. Every refusal records nothing
// and places nothing.

const DIGEST = `sha256:${'e'.repeat(64)}`;
const ONBOARDING = ['setup', 'web-address', 'first-deploy'];
const KEY = 'ab'.repeat(32);
const PENDING = `pending:${KEY}`;

let fx: Fixture;
let owner: OwnerDb;
let counter = 500;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterAll(async () => {
  await fx.close();
});

const uuidOf = (prefix: string, n: number): string =>
  `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

function estate(): EstateSettings {
  counter += 1;
  return {
    hosts: [`check-host-${String(counter)}`],
    perHostLimit: 5,
    mediaBucket: 'media-bucket-1',
    imageDigest: DIGEST,
    mediaMode: 'gateway',
  };
}

/** A real tenant, not paid, with the organisation given; returns its id. */
async function newTenant(organisation?: string, named = true): Promise<string> {
  counter += 1;
  const tenantId = uuidOf('cccccccc', counter);
  await owner.registerTenant({
    tenantId,
    zitadelOrgId: organisation ?? `org-${String(counter)}`,
    kind: 'REAL',
    ...(named ? { tenantName: `check-${String(counter)}` } : {}),
  });
  await linkTrial(fx, tenantId);
  return tenantId;
}

/** A real tenant whose organisation is a placeholder; its account holds `key`, by default the placeholder's own. */
async function newPendingTenant(key?: string | null): Promise<string> {
  counter += 1;
  const hex = String(counter).padStart(64, '0');
  const organisation = `pending:${hex}`;
  const tenantId = await newTenant(organisation);
  const held = key === undefined ? hex : key;
  if (held !== null) {
    await fx.adminDb
      .update(account)
      .set({ signupKey: held })
      .where(eq(account.identityOrgId, organisation));
  }
  return tenantId;
}

const approvalFor = (tenantId: string, scopes: readonly string[] = ONBOARDING) => {
  counter += 1;
  return {
    approvalId: uuidOf('dddddddd', counter),
    tenantId,
    approvedAt: '2026-12-12T10:00:00.000Z',
    scopes,
  };
};

const nothingHappened = async (tenantId: string) => {
  expect(await owner.approvalsOf(tenantId)).toEqual([]);
  expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
};

describe('the rules, as pure functions', () => {
  const tenant = (
    zitadelOrgId: string,
    tenantName: string | null = 'site',
    slot: number | null = null,
    signupKey: string | null = null,
    demoId: string | null = 'trial'
  ) => ({
    zitadelOrgId,
    tenantName,
    slot,
    signupKey,
    demoId,
  });

  it('refuses a tenant that came from no trial, before anything else', () => {
    expect(failedChecks(tenant('org-1', 'site', null, null, null), 'paid')).toEqual(['no-trial']);
    expect(failedChecks(tenant('org-1', 'site', null, null, null), null)).toEqual([
      'no-trial',
      'not-paid',
    ]);
    // The estate's own demo-tenant came from none and is held to no rule.
    expect(failedChecks(tenant('none:demo-tenant', 'demo-tenant', 0, null, null), null)).toEqual(
      []
    );
  });

  it('lets a paid sign-up with no trial through the trial rule, and refuses every other', () => {
    const real = 'org-12';
    // The sign-up's own mark, held by its account, and the real organisation that replaced it.
    expect(failedChecks(tenant(PENDING, 'site', null, KEY, null), 'paid')).toEqual([]);
    expect(failedChecks(tenant(real, 'site', null, KEY, null), 'paid')).toEqual([]);
    expect(isPaidSignUp(tenant(PENDING, 'site', null, KEY, null))).toBe(true);
    // Unpaid is still refused, by payment.
    expect(failedChecks(tenant(PENDING, 'site', null, KEY, null), null)).toEqual(['not-paid']);
    // No sign-up key, or a mark the account does not vouch for: no trial, so refused.
    expect(failedChecks(tenant(real, 'site', null, null, null), 'paid')).toEqual(['no-trial']);
    expect(failedChecks(tenant(PENDING, 'site', null, null, null), 'paid')).toEqual([
      'no-trial',
      'sign-in-not-ready',
    ]);
    expect(
      failedChecks(tenant(`pending:${'cd'.repeat(32)}`, 'site', null, KEY, null), 'paid')
    ).toEqual(['no-trial', 'sign-in-not-ready']);
    expect(isPaidSignUp(tenant(real, 'site', null, null, null))).toBe(false);
    // A trial of its own is never needed to be checked for a sign-up: the trial is there.
    expect(failedChecks(tenant(PENDING, 'site', null, KEY, 'trial'), 'paid')).toEqual([]);
  });

  it('refuses a paid sign-up whose trial is open but was not linked, even with its own mark', () => {
    const open = { ...tenant(PENDING, 'site', null, KEY, null), unlinkedTrialOpen: true };
    expect(failedChecks(open, 'paid')).toEqual(['trial-not-ended']);
    expect(failedChecks({ ...open, unlinkedTrialOpen: false }, 'paid')).toEqual([]);
    // A linked trial is never refused by this rule.
    expect(
      failedChecks(
        { ...tenant(PENDING, 'site', null, KEY, 'trial'), unlinkedTrialOpen: true },
        'paid'
      )
    ).toEqual([]);
  });

  it('reads an organisation as ready, exempt or refused', () => {
    expect(signInOf(tenant('org-12'))).toBe('ready');
    expect(signInOf(tenant('291834756102'))).toBe('ready');
    expect(signInOf(tenant(PENDING, 'site', null, KEY))).toBe('ready');
    // A placeholder its account does not vouch for can never be matched to anyone.
    expect(signInOf(tenant(PENDING))).toBe('refused');
    expect(signInOf(tenant(PENDING, 'site', null, 'cd'.repeat(32)))).toBe('refused');
    for (const refused of [
      'none:site',
      'None:site',
      'pending:',
      'pending:abc',
      `pending:${'AB'.repeat(32)}`,
      `pending:${'ab'.repeat(31)}`,
      `Pending:${'ab'.repeat(32)}`,
      `${PENDING} `,
      '',
      ' ',
      'org 1',
    ]) {
      expect(signInOf(tenant(refused)), refused).toBe('refused');
    }
    expect(signInOf(tenant('none:demo-tenant', 'demo-tenant', 0))).toBe('exempt');
  });

  it('exempts the demo-tenant at slot 0 and nothing near it', () => {
    expect(failedChecks(tenant('none:demo-tenant', 'demo-tenant', 0), null)).toEqual([]);
    for (const near of [
      tenant('none:demo-tenant', 'demo-tenant', 1),
      tenant('none:demo-tenant', 'demo-tenant', null),
      tenant('none:demo-tenant', 'another', 0),
      tenant('none:other', 'demo-tenant', 0),
    ]) {
      expect(failedChecks(near, 'paid')).toEqual(['sign-in-not-ready']);
    }
  });

  it('refuses a tenant with no name, after payment and before sign-in', () => {
    expect(failedChecks(tenant('org-1', null), 'paid')).toEqual(['name-missing']);
    expect(failedChecks(tenant('none:x', null), null)).toEqual([
      'not-paid',
      'name-missing',
      'sign-in-not-ready',
    ]);
  });

  it('names payment first, and treats no billing record as unpaid', () => {
    expect(failedChecks(tenant('none:x'), null)).toEqual(['not-paid', 'sign-in-not-ready']);
    expect(failedChecks(tenant('org-1'), 'unpaid')).toEqual(['not-paid']);
    expect(failedChecks(tenant('org-1'), 'overdue')).toEqual(['not-paid']);
    expect(failedChecks(tenant('org-1'), 'paid')).toEqual([]);
  });

  it('names which kind of refused sign-in a tenant is: no-sign-in, left, or broken', () => {
    const key = 'cd'.repeat(32);
    expect(signInRefusalOf('none:site-7')).toBe('no-sign-in');
    expect(signInRefusalOf(`erased:${key}`)).toBe('left');
    expect(signInRefusalOf(`pending:${key}`)).toBe('broken');
    expect(signInRefusalOf('pending:')).toBe('broken');
    expect(signInOf(tenant('none:site-7'))).toBe('refused');
    expect(signInOf(tenant(`erased:${key}`))).toBe('refused');
  });

  it('knows a placeholder only in its exact form', () => {
    expect(isPendingOrganisation(PENDING)).toBe(true);
    expect(isPendingOrganisation(PENDING.toUpperCase())).toBe(false);
    expect(isPendingOrganisation('pending:')).toBe(false);
  });
});

describe('payment', () => {
  it('refuses a tenant with no billing record, and records and places nothing', async () => {
    const tenantId = await newTenant();
    await expect(owner.approveAndPlace(approvalFor(tenantId), estate())).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await nothingHappened(tenantId);
  });

  it('refuses unpaid and overdue, and accepts paid', async () => {
    const tenantId = await newTenant();
    await owner.setBillingReference(tenantId, 'INV-1');
    const settings = estate();
    const approval = approvalFor(tenantId);
    await expect(owner.approveAndPlace(approval, settings)).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await owner.setPaymentState(tenantId, 'overdue');
    await expect(owner.approveAndPlace(approval, settings)).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await nothingHappened(tenantId);

    await owner.setPaymentState(tenantId, 'paid');
    const result = await owner.approveAndPlace(approval, settings);
    expect(result.placement?.slot).toBe(1);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('does not refuse a replay of an approval already recorded for a placed tenant that later went overdue', async () => {
    const tenantId = await newTenant();
    await owner.markPaid(tenantId, 'INV-2');
    const settings = estate();
    const approval = approvalFor(tenantId);
    const placed = await owner.approveAndPlace(approval, settings);
    await owner.setPaymentState(tenantId, 'overdue');
    expect(await owner.approveAndPlace(approval, settings)).toEqual(placed);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('refuses a new approval for a placed tenant that is no longer paid', async () => {
    const tenantId = await newTenant();
    await owner.markPaid(tenantId, 'INV-3');
    const settings = estate();
    await owner.approveAndPlace(approvalFor(tenantId), settings);
    await owner.setPaymentState(tenantId, 'unpaid');
    await expect(owner.approveAndPlace(approvalFor(tenantId), settings)).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('places a tenant whose earlier approval was recorded plainly, only once it has paid', async () => {
    const tenantId = await newTenant();
    const approval = approvalFor(tenantId);
    await seedApproval(owner, approval);
    const settings = estate();
    await expect(owner.approveAndPlace(approval, settings)).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await owner.markPaid(tenantId, 'INV-4');
    expect((await owner.approveAndPlace(approval, settings)).placement?.slot).toBe(1);
  });

  it('records a departure for an unpaid tenant: leaving needs no payment', async () => {
    const tenantId = await newTenant();
    const result = await owner.approveAndPlace(approvalFor(tenantId, ['departure']), estate());
    expect(result.placement).toBeNull();
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });

  it('refuses a demo slot, and replays one approved before the rule as it was', async () => {
    const approval = approvalFor(TENANT_B);
    await expect(owner.approveAndPlace(approval, estate())).rejects.toBeInstanceOf(
      TenantTrialError
    );
    expect(await owner.approvalsOf(TENANT_B)).toEqual([]);
    await seedApproval(owner, approval);
    expect((await owner.approveAndPlace(approval, estate())).placement).toBeNull();
    expect(await owner.approvalsOf(TENANT_B)).toHaveLength(1);
  });
});

describe('the tenant has a name', () => {
  it('refuses a paid tenant with a real organisation and no name, and records nothing', async () => {
    const tenantId = await newTenant(undefined, false);
    await owner.markPaid(tenantId, 'INV-15');
    await expect(owner.approveAndPlace(approvalFor(tenantId), estate())).rejects.toBeInstanceOf(
      TenantNameMissingError
    );
    await nothingHappened(tenantId);
    expect(await owner.approvalReadinessOf(tenantId, estate())).toMatchObject({
      blockers: ['name-missing'],
    });
  });
});

describe('with no estate settings: the file decides only whether a place is given', () => {
  it('refuses an unpaid tenant, and records nothing', async () => {
    const tenantId = await newTenant();
    await expect(owner.approveAndPlace(approvalFor(tenantId))).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
    await nothingHappened(tenantId);
  });

  it('refuses an unusable organisation and a missing name, and records nothing', async () => {
    counter += 1;
    const bad = await newTenant(`none:site-${String(counter)}`);
    await owner.markPaid(bad, 'INV-16');
    await expect(owner.approveAndPlace(approvalFor(bad))).rejects.toBeInstanceOf(
      TenantSignInNotReadyError
    );
    const nameless = await newTenant(undefined, false);
    await owner.markPaid(nameless, 'INV-17');
    await expect(owner.approveAndPlace(approvalFor(nameless))).rejects.toBeInstanceOf(
      TenantNameMissingError
    );
    await nothingHappened(bad);
    await nothingHappened(nameless);
  });

  it('records a paid tenant and places it nowhere, repeating it as the same record', async () => {
    const tenantId = await newTenant();
    await owner.markPaid(tenantId, 'INV-18');
    const approval = approvalFor(tenantId);
    const first = await owner.approveAndPlace(approval);
    expect(first.placement?.host).toBeNull();
    expect(await owner.approveAndPlace(approval)).toEqual(first);
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
  });

  it('says nothing is allocated, and still lists what blocks', async () => {
    const tenantId = await newTenant();
    expect(await owner.approvalReadinessOf(tenantId)).toMatchObject({
      payment: 'unpaid',
      place: 'not-allocated',
      blockers: ['not-paid'],
    });
  });

  it('still records a departure, and still refuses a demo slot', async () => {
    const tenantId = await newTenant();
    await owner.approveAndPlace(approvalFor(tenantId, ['departure']));
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
    const before = (await owner.approvalsOf(TENANT_B)).length;
    await expect(owner.approveAndPlace(approvalFor(TENANT_B))).rejects.toBeInstanceOf(
      TenantTrialError
    );
    expect(await owner.approvalsOf(TENANT_B)).toHaveLength(before);
  });
});

describe('the identity organisation', () => {
  it('places a tenant whose organisation is a well-formed placeholder', async () => {
    const tenantId = await newPendingTenant();
    await owner.markPaid(tenantId, 'INV-5');
    const result = await owner.approveAndPlace(approvalFor(tenantId), estate());
    expect(result.placement?.slot).toBe(1);
  });

  it.each([
    ['a no-sign-in mark', () => `none:site-${String(counter)}`],
    ['a malformed placeholder', () => `pending:${String(counter)}`],
    [
      'an upper-case placeholder',
      () => `pending:${'AB'.repeat(31)}${String(counter).padStart(2, '0')}`,
    ],
    ['a mark in the wrong case', () => `None:site-${String(counter)}`],
  ])('refuses %s, even when paid, and records and places nothing', async (_why, organisation) => {
    counter += 1;
    const tenantId = await newTenant(organisation());
    await owner.markPaid(tenantId, 'INV-6');
    await expect(owner.approveAndPlace(approvalFor(tenantId), estate())).rejects.toBeInstanceOf(
      TenantSignInNotReadyError
    );
    await nothingHappened(tenantId);
  });

  it.each([
    ['holds no key', () => null],
    ['holds another sign-up key', () => 'cd'.repeat(32)],
  ])('refuses a placeholder whose account %s, even when paid', async (_why, key) => {
    const tenantId = await newPendingTenant(key());
    await owner.markPaid(tenantId, 'INV-14');
    await expect(owner.approveAndPlace(approvalFor(tenantId), estate())).rejects.toBeInstanceOf(
      TenantSignInNotReadyError
    );
    await nothingHappened(tenantId);
    expect(await owner.approvalReadinessOf(tenantId, estate())).toMatchObject({
      signIn: 'refused',
      blockers: ['sign-up-broken'],
    });
  });

  it('names payment before the organisation when both fail', async () => {
    counter += 1;
    const tenantId = await newTenant(`none:site-${String(counter)}`);
    await expect(owner.approveAndPlace(approvalFor(tenantId), estate())).rejects.toBeInstanceOf(
      TenantNotPaidError
    );
  });

  it('keeps the demo-tenant at slot 0 working with no payment and a no-sign-in mark', async () => {
    const tenantId = uuidOf('eeeeeeee', 1);
    await owner.registerTenant({
      tenantId,
      zitadelOrgId: 'none:demo-tenant',
      kind: 'REAL',
      tenantName: 'demo-tenant',
    });
    const host = `demo-host-${String(counter)}`;
    await owner.setPlacement(tenantId, { ring: 'entry', host, slot: 0 }, 'test');
    const result = await owner.approveAndPlace(approvalFor(tenantId), estate());
    expect(result.placement).toEqual({ ring: 'entry', host, slot: 0 });
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);
  });
});

describe('what the owner sees before approving', () => {
  it('says unpaid, what the sign-in is and whether there is room, and lists what blocks', async () => {
    const tenantId = await newPendingTenant();
    const settings = estate();
    expect(await owner.approvalReadinessOf(tenantId, settings)).toEqual({
      payment: 'unpaid',
      billingReference: null,
      signIn: 'ready',
      place: 'free',
      blockers: ['not-paid'],
    });
    await owner.markPaid(tenantId, 'INV-7');
    expect(await owner.approvalReadinessOf(tenantId, settings)).toEqual({
      payment: 'paid',
      billingReference: 'INV-7',
      signIn: 'ready',
      place: 'free',
      blockers: [],
    });
  });

  it('lists every rule failed, payment first, and says a full estate is full', async () => {
    counter += 1;
    const tenantId = await newTenant(`none:ready-${String(counter)}`);
    const full: EstateSettings = { ...estate(), perHostLimit: 1 };
    const filler = await newTenant();
    await owner.markPaid(filler, 'INV-8');
    await owner.approveAndPlace(approvalFor(filler), full);
    expect(await owner.approvalReadinessOf(tenantId, full)).toMatchObject({
      signIn: 'refused',
      place: 'full',
      blockers: ['not-paid', 'no-sign-in', 'no-free-place'],
    });
  });

  it('says a placed tenant is placed, and a returning one is blocked as returned', async () => {
    const placed = await newTenant();
    await owner.markPaid(placed, 'INV-9');
    const settings = estate();
    await owner.approveAndPlace(approvalFor(placed), settings);
    expect(await owner.approvalReadinessOf(placed, settings)).toMatchObject({
      place: 'placed',
      blockers: [],
    });
    await owner.approveAndPlace(approvalFor(placed, ['departure']), settings);
    expect(await owner.approvalReadinessOf(placed, settings)).toMatchObject({
      blockers: ['returned'],
    });
  });

  it('is null for a tenant that is not registered, and a demo slot has no trial to promote', async () => {
    expect(await owner.approvalReadinessOf(uuidOf('ffffffff', 1), estate())).toBeNull();
    expect(await owner.approvalReadinessOf(TENANT_B, estate())).toMatchObject({
      blockers: ['no-trial'],
    });
  });
});

describe('marking paid with the reference', () => {
  it('writes the reference and the state together, and again with the same values', async () => {
    const tenantId = await newTenant();
    const first = await owner.markPaid(tenantId, 'INV-10');
    expect(first).toMatchObject({ billingReference: 'INV-10', paymentState: 'paid' });
    const again = await owner.markPaid(tenantId, 'INV-10');
    expect(again).toEqual(first);
    expect(await owner.billingOf(tenantId)).toEqual(first);
  });

  it('refuses a reference that is not opaque and leaves no billing record', async () => {
    const tenantId = await newTenant();
    await expect(owner.markPaid(tenantId, '4242 4242 4242 4242')).rejects.toThrow();
    await expect(owner.markPaid(tenantId, 'a b')).rejects.toThrow();
    expect(await owner.billingOf(tenantId)).toBeNull();
  });

  it('corrects a reference on a tenant already paid, and keeps when it was paid', async () => {
    const tenantId = await newTenant();
    const first = await owner.markPaid(tenantId, 'INV-11');
    const second = await owner.markPaid(tenantId, 'INV-12');
    expect(second.billingReference).toBe('INV-12');
    expect(second.stateChangedAt).toEqual(first.stateChangedAt);
  });

  it('refuses a demo slot', async () => {
    await expect(owner.markPaid(TENANT_B, 'INV-13')).rejects.toBeInstanceOf(TenantNotBillableError);
  });
});

describe('a sign-up whose trial is open but was not linked', () => {
  it('is refused as having no trial, and records nothing', async () => {
    counter += 1;
    const subject = `subject-unlinked-${randomUUID()}`;
    const name = `unlinked-${String(counter)}`;
    // The trial is submitted but not running, so the sign-up is not linked to it.
    await new ProspectDb(fx.prospect).submit(trialRequest(subject));
    await new ProspectDb(fx.prospect).signUp(subject, name);
    const [row] = await fx.adminDb
      .select({ tenantId: tenantRegister.tenantId, demoId: tenantRegister.demoId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantName, name));
    if (row === undefined) throw new Error('the sign-up made no register row');
    expect(row.demoId).toBeNull();
    await owner.markPaid(row.tenantId, `INV-unlinked-${String(counter)}`);
    expect(await owner.approvalReadinessOf(row.tenantId, estate())).toMatchObject({
      blockers: ['trial-not-ended'],
    });
    await expect(owner.approveAndPlace(approvalFor(row.tenantId), estate())).rejects.toBeInstanceOf(
      TenantTrialError
    );
    await nothingHappened(row.tenantId);
  });
});
