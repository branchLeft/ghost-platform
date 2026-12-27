import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from '../src/prospect/index.js';
import { TenantDb } from '../src/tenant/session.js';
import { bindTenant } from '../src/tenant/scope.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoSlotBinding, demoStateEvent, demoUpgradeHold, tenantRegister } from '../src/schema.js';
import { OwnerDb } from '../src/owner/index.js';
import { UpgradeHoldRefusedError } from '../src/upgradeHold.js';
import { DemoEndHeldError } from '../src/demoEnd.js';
import { newAccount, createFixture, type Fixture } from './helpers.js';
import { withFunctionChanged } from './sqlSabotage.js';

// A trial whose term has passed while its customer's upgrade request is open. The sweep must not
// expire it; the same trial with no request is expired as before (the control).

const DAY = 24 * 60 * 60 * 1000;

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A LIVE trial whose term started `daysAgo` days ago, with the tenant that came from it on the register. */
async function trialWithTermStartedDaysAgo(
  daysAgo: number
): Promise<{ demoId: string; tenantId: string; address: string }> {
  const address = `trial-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const issued = new Date(Date.now() - daysAgo * DAY);
  await fx.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 3,
    previousSequence: 2,
    fromState: 'CLAIMED',
    toState: 'PROVISIONING',
    leaseIssuedAt: issued,
    leaseEndsAt: new Date(issued.getTime() + 7 * DAY),
    recordedAt: issued,
  });
  await provisioner.transition(demoId, 'LIVE');
  const tenantId = randomUUID();
  await fx.adminDb.insert(tenantRegister).values({
    tenantId,
    zitadelOrgId: `org-${tenantId}`,
    kind: 'REAL',
    accountId: await newAccount(fx.adminDb, `org-${tenantId}`),
    demoId,
  });
  return { demoId, tenantId, address };
}

/** Writes a hold as the database's own owner would: the trigger runs as it does for a customer. */
async function holdOf(demoId: string, tenantId: string): Promise<string> {
  const holdId = randomUUID();
  await fx.adminDb.insert(demoUpgradeHold).values({
    holdEventId: holdId,
    holdId,
    demoId,
    tenantId,
    kind: 'held',
    reason: null,
  });
  return holdId;
}

/** The messages of a rejection and of its causes: the ORM wraps the database's own message. */
async function messagesOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '';
  } catch (error) {
    const messages: string[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
      messages.push(String((current as { message?: unknown }).message ?? ''));
      current = (current as { cause?: unknown }).cause;
    }
    return messages.join('\n');
  }
}

async function latestState(demoId: string): Promise<string> {
  const [row] = await fx.adminDb
    .select({ toState: demoStateEvent.toState })
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId))
    .orderBy(desc(demoStateEvent.sequence))
    .limit(1);
  return row?.toState ?? 'none';
}

describe('a trial past its term with an upgrade request open', () => {
  it('survives the sweep: the demo is not expired and stays LIVE', async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    await holdOf(demoId, tenantId);
    expect(await provisioner.expireIfDue(demoId)).toBe(false);
    expect(await latestState(demoId)).toBe('LIVE');
  });

  it('is expired by the sweep when it has no request (the control)', async () => {
    const { demoId } = await trialWithTermStartedDaysAgo(8);
    expect(await provisioner.expireIfDue(demoId)).toBe(true);
    expect(await latestState(demoId)).toBe('EXPIRING');
  });

  it('is never reset or purged: a transition to EXPIRING is refused while the hold stands', async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    await holdOf(demoId, tenantId);
    await expect(provisioner.transition(demoId, 'EXPIRING')).rejects.toBeInstanceOf(
      UpgradeHoldRefusedError
    );
  });
});

describe('a hold and a sweep that meet', () => {
  it('either the hold is written first and the demo is kept, or the sweep has begun and the hold is refused', async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    const [sweep, hold] = await Promise.allSettled([
      provisioner.expireIfDue(demoId),
      holdOf(demoId, tenantId),
    ]);
    const state = await latestState(demoId);
    const holdWritten = hold.status === 'fulfilled';
    if (holdWritten) {
      // The hold won: the sweep did not expire the demo.
      expect(state).toBe('LIVE');
    } else {
      // The sweep began first: the hold was refused, and the demo is EXPIRING.
      expect(state).toBe('EXPIRING');
      expect(sweep.status).toBe('fulfilled');
    }
    // Never both: an accepted hold on an expired demo.
    expect(holdWritten && state === 'EXPIRING').toBe(false);
  });

  it('a hold on a demo already EXPIRING is refused as too late', async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    await provisioner.expireIfDue(demoId);
    expect(await messagesOf(holdOf(demoId, tenantId))).toMatch(/too-late/);
  });
});

describe('the hold ends only by a named reason', () => {
  it("the customer's erasure request ends the open hold, named erasure-requested, in the same transaction", async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    const holdId = await holdOf(demoId, tenantId);
    expect(await new TenantDb(fx.tenant).requestOwnErasure(bindTenant(tenantId))).toBe(true);
    const rows = await fx.adminDb
      .select({ kind: demoUpgradeHold.kind, reason: demoUpgradeHold.reason })
      .from(demoUpgradeHold)
      .where(eq(demoUpgradeHold.holdId, holdId));
    expect(rows).toContainEqual({ kind: 'released', reason: 'erasure-requested' });
    // With the hold ended, the sweep may expire the trial as it would any other.
    expect(await provisioner.expireIfDue(demoId)).toBe(true);
  });

  it("the customer's own release names controller-not-recorded, and a second release is left as it is", async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    const holdId = await holdOf(demoId, tenantId);
    const db = new TenantDb(fx.tenant);
    await db.releaseHold(bindTenant(tenantId), holdId, 'controller-not-recorded');
    await db.releaseHold(bindTenant(tenantId), holdId, 'controller-not-recorded');
    const rows = await fx.adminDb
      .select({ kind: demoUpgradeHold.kind, reason: demoUpgradeHold.reason })
      .from(demoUpgradeHold)
      .where(eq(demoUpgradeHold.holdId, holdId));
    expect(rows.filter((r) => r.kind === 'released')).toEqual([
      { kind: 'released', reason: 'controller-not-recorded' },
    ]);
  });

  it("the customer's login cannot name promotion-recorded: only the controller's mark writes it", async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(8);
    const holdId = await holdOf(demoId, tenantId);
    await expect(
      new TenantDb(fx.tenant).releaseHold(
        bindTenant(tenantId),
        holdId,
        'promotion-recorded' as 'controller-not-recorded'
      )
    ).rejects.toThrow();
  });
});

describe('the owner lists every open hold, oldest first', () => {
  it('lists each open hold with its customer, slot and time, oldest first, and leaves out a released one', async () => {
    const owner = new OwnerDb(fx.owner);
    const first = await trialWithTermStartedDaysAgo(1);
    const second = await trialWithTermStartedDaysAgo(1);
    const third = await trialWithTermStartedDaysAgo(1);
    await fx.adminDb
      .update(tenantRegister)
      .set({ tenantName: 'held-alpha' })
      .where(eq(tenantRegister.tenantId, first.tenantId));
    await fx.adminDb
      .update(tenantRegister)
      .set({ tenantName: 'held-beta' })
      .where(eq(tenantRegister.tenantId, second.tenantId));
    await fx.adminDb.insert(demoSlotBinding).values({ demoId: first.demoId, slot: 3 });
    // A pause between the presses: the time is kept to the millisecond, so two in one millisecond would tie.
    const firstHold = await holdOf(first.demoId, first.tenantId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const secondHold = await holdOf(second.demoId, second.tenantId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const thirdHold = await holdOf(third.demoId, third.tenantId);
    await fx.adminDb.insert(demoUpgradeHold).values({
      holdEventId: randomUUID(),
      holdId: thirdHold,
      demoId: third.demoId,
      tenantId: third.tenantId,
      kind: 'released',
      reason: 'controller-not-recorded',
    });
    // Earlier tests in this file leave their own open holds: the list is checked for this test's rows,
    // and for its order over the whole list.
    const list = await owner.openHolds();
    const mine = new Set([firstHold, secondHold, thirdHold]);
    const ours = list.filter((h) => mine.has(h.holdId));
    expect(ours.map((h) => h.holdId)).toEqual([firstHold, secondHold]);
    expect(ours[0]).toMatchObject({ customer: 'held-alpha', slot: 3, demoId: first.demoId });
    expect(ours[0]?.askedAt).toBeInstanceOf(Date);
    expect(ours[1]).toMatchObject({ customer: 'held-beta', slot: null });
    const times = list.map((h) => h.askedAt.getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('is given the slot of a trial only while its hold is open', async () => {
    const [held, released, never] = [
      await trialWithTermStartedDaysAgo(1),
      await trialWithTermStartedDaysAgo(1),
      await trialWithTermStartedDaysAgo(1),
    ];
    await fx.adminDb.insert(demoSlotBinding).values([
      { demoId: held.demoId, slot: 1 },
      { demoId: released.demoId, slot: 2 },
      { demoId: never.demoId, slot: 4 },
    ]);
    // Released once and asked for again: the open hold counts, whatever came before it.
    for (const { trial, again } of [
      { trial: held, again: true },
      { trial: released, again: false },
    ]) {
      const holdId = await holdOf(trial.demoId, trial.tenantId);
      await fx.adminDb.insert(demoUpgradeHold).values({
        holdEventId: randomUUID(),
        holdId,
        demoId: trial.demoId,
        tenantId: trial.tenantId,
        kind: 'released',
        reason: 'controller-not-recorded',
      });
      if (again) await holdOf(trial.demoId, trial.tenantId);
    }
    const asked = `{${[held, released, never].map((trial) => trial.demoId).join(',')}}`;
    const given = async () =>
      (
        await new OwnerDb(fx.owner).run((tx) =>
          tx.execute(
            sql`SELECT demo_id, slot FROM portal.held_demo_slots(${asked}::uuid[]) ORDER BY slot`
          )
        )
      ).rows;
    expect(await given()).toEqual([{ demo_id: held.demoId, slot: 1 }]);
    // Red: without the rule on the release a hold that has ended counts, and without the rule on the
    // hold every trial's slot is given.
    const slots = 'portal.held_demo_slots(uuid[])';
    const ended = await withFunctionChanged(
      fx.admin,
      slots,
      [["r.kind = 'released'", 'false', 1]],
      given
    );
    expect(ended).toHaveLength(2);
    const any = await withFunctionChanged(
      fx.admin,
      slots,
      [['AND EXISTS', 'AND true OR false AND EXISTS', 1]],
      given
    );
    expect(any).toHaveLength(3);
  });
});

describe('two open holds are released in one fixed order (lock order)', () => {
  it("the customer's erasure releases both open holds in hold_id order, whatever order they were written in", async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(1);
    // Written high id first: the heap order is the opposite of the id order.
    const high = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const low = '00000000-0000-4000-8000-000000000001';
    for (const holdId of [high, low]) {
      await fx.adminDb.insert(demoUpgradeHold).values({
        holdEventId: holdId,
        holdId,
        demoId,
        tenantId,
        kind: 'held',
        reason: null,
      });
    }
    expect(await new TenantDb(fx.tenant).requestOwnErasure(bindTenant(tenantId))).toBe(true);
    // Rows are appended in the order they are written, so the release rows' physical order is the
    // order the erasure released them.
    const released = await fx.adminDb
      .select({ holdId: demoUpgradeHold.holdId })
      .from(demoUpgradeHold)
      .where(and(eq(demoUpgradeHold.tenantId, tenantId), eq(demoUpgradeHold.kind, 'released')))
      .orderBy(sql`ctid`);
    expect(released.map((r) => r.holdId)).toEqual([low, high]);
  });
});

describe('each press holds its own trial (M1, M2) and an end waits for the hold (H5)', () => {
  it('two presses write two holds, and ending one leaves the other open', async () => {
    const { demoId, tenantId } = await trialWithTermStartedDaysAgo(1);
    const db = new TenantDb(fx.tenant);
    const first = await db.holdForUpgrade(bindTenant(tenantId));
    const second = await db.holdForUpgrade(bindTenant(tenantId));
    expect(second.holdId).not.toBe(first.holdId);
    await db.releaseHold(bindTenant(tenantId), first.holdId, 'controller-not-recorded');
    const rows = await fx.adminDb
      .select({ holdId: demoUpgradeHold.holdId, kind: demoUpgradeHold.kind })
      .from(demoUpgradeHold)
      .where(eq(demoUpgradeHold.demoId, demoId));
    const released = new Set(rows.filter((r) => r.kind === 'released').map((r) => r.holdId));
    const open = rows.filter((r) => r.kind === 'held' && !released.has(r.holdId));
    expect(open.map((r) => r.holdId)).toEqual([second.holdId]);
  });

  it('a press after an erasure request is refused as too late, and opens no hold', async () => {
    const { tenantId } = await trialWithTermStartedDaysAgo(1);
    const db = new TenantDb(fx.tenant);
    await db.requestOwnErasure(bindTenant(tenantId));
    await expect(db.holdForUpgrade(bindTenant(tenantId))).rejects.toMatchObject({
      refusal: 'too-late',
    });
  });

  it('an end request is refused while a hold is open, and recorded once the hold is released', async () => {
    const { demoId, tenantId, address } = await trialWithTermStartedDaysAgo(1);
    const db = new TenantDb(fx.tenant);
    const hold = await db.holdForUpgrade(bindTenant(tenantId));
    await expect(prospect.requestEnd(address)).rejects.toBeInstanceOf(DemoEndHeldError);
    await db.releaseHold(bindTenant(tenantId), hold.holdId, 'controller-not-recorded');
    await expect(prospect.requestEnd(address)).resolves.toEqual({ demoId });
  });
});
