import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SLOT_COUNT } from '../src/demoStates.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoStopRequest, demoStateEvent, moveApproval } from '../src/schema.js';
import { createFixture, signUpFromTrial, type Fixture } from './helpers.js';

// The owner's stop, on record, and the two provisioner calls the stop worker
// makes: `claimStop` (the atomic recheck before any reset) and `markKilled`
// (the last step, refused for any demo that holds no slot). Each guard has a
// case that only passes because the guard is there.

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;
/** Cycles through the valid slots (0..SLOT_COUNT-1); demo_slot_binding bounds slot to 0-5. */
let nextSlot = 0;
function takeSlot(): number {
  const slot = nextSlot;
  nextSlot = (nextSlot + 1) % SLOT_COUNT;
  return slot;
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A demo that is LIVE on its own slot; returns its id and the slot number it holds. */
async function liveDemo(): Promise<{ demoId: string; slot: number }> {
  const address = `stop-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  const slot = takeSlot();
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.allocateHostname(demoId);
  await provisioner.bindSlot(demoId, slot);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return { demoId, slot };
}

/** Puts the demo on the owner's stop table, as the owner's console does. */
async function askStop(demoId: string): Promise<void> {
  await fx.adminDb.insert(demoStopRequest).values({ demoId });
}

async function storedEventCount(demoId: string): Promise<number> {
  const rows = await fx.adminDb
    .select()
    .from(demoStateEvent)
    .where(eq(demoStateEvent.demoId, demoId));
  return rows.length;
}

describe('the stop claim before any reset', () => {
  it('claims a running trial that is on the stop table, on the slot it holds, and writes nothing', async () => {
    const { demoId, slot } = await liveDemo();
    await askStop(demoId);
    const before = await storedEventCount(demoId);
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(true);
    expect(await storedEventCount(demoId)).toBe(before);
  });

  it('refuses a trial that is not on the stop table', async () => {
    const { demoId, slot } = await liveDemo();
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(false);
  });

  it('refuses a demo id that is not on record at all', async () => {
    const { slot } = await liveDemo();
    expect(await provisioner.claimStop('00000000-0000-4000-8000-000000000000', String(slot))).toBe(
      false
    );
  });

  it('refuses a slot that does not match the binding', async () => {
    const { demoId, slot } = await liveDemo();
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, String(slot + 1000))).toBe(false);
  });

  it('refuses a promoted trial, even on the stop table', async () => {
    const { demoId, slot } = await liveDemo();
    await askStop(demoId);
    await provisioner.transition(demoId, 'PROMOTING');
    await provisioner.transition(demoId, 'PROMOTED');
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(false);
  });

  it('refuses a failed trial, even on the stop table', async () => {
    const address = `stop-${randomUUID()}@example.test`;
    const { demoId } = await prospect.submit({
      verifiedSubject: `subject-of-${address}`,
      verifiedAddress: address,
      publicationName: 'PUBLICATION_NAME',
      newToGhost: true,
      outletType: 'local-news',
      consentWording: 'CONSENT_CONTACT_WORDING',
      explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
    });
    const slot = takeSlot();
    await provisioner.beginDemo(demoId);
    await provisioner.transition(demoId, 'CLAIMED');
    await provisioner.allocateHostname(demoId);
    await provisioner.bindSlot(demoId, slot);
    await provisioner.transition(demoId, 'PROVISIONING');
    await provisioner.transition(demoId, 'FAILED');
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(false);
  });

  it('refuses a trial already KILLED', async () => {
    const { demoId, slot } = await liveDemo();
    await askStop(demoId);
    await provisioner.markKilled(demoId);
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(false);
  });
});

describe('the kill, last in the stop', () => {
  it('moves a slot-holding trial to KILLED', async () => {
    const { demoId } = await liveDemo();
    await provisioner.markKilled(demoId);
    expect((await provisioner.currentState(demoId))?.toState).toBe('KILLED');
  });

  it('refuses a promoted trial, which holds no slot', async () => {
    const { demoId } = await liveDemo();
    await provisioner.transition(demoId, 'PROMOTING');
    await provisioner.transition(demoId, 'PROMOTED');
    await expect(provisioner.markKilled(demoId)).rejects.toThrow(/does not hold a slot/);
    expect((await provisioner.currentState(demoId))?.toState).toBe('PROMOTED');
  });

  it('refuses a trial already KILLED', async () => {
    const { demoId } = await liveDemo();
    await provisioner.markKilled(demoId);
    await expect(provisioner.markKilled(demoId)).rejects.toThrow(/does not hold a slot/);
  });
});

describe('the stops still to carry out', () => {
  it('lists a stop on record whose trial is not KILLED, and drops it once KILLED', async () => {
    const { demoId } = await liveDemo();
    await askStop(demoId);
    expect(await provisioner.stopRequested()).toContain(demoId);
    await provisioner.markKilled(demoId);
    expect(await provisioner.stopRequested()).not.toContain(demoId);
  });
});

/** Records a live move approval for the demo, as the owner's approval does; the provisioner may read its demo_id. */
async function moveApprovalFor(tenantId: string, demoId: string): Promise<void> {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  await fx.adminDb.insert(moveApproval).values({
    approvalId: randomUUID(),
    requestId: randomUUID(),
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date(now.getTime() - 60_000),
    consentWordingVersion: 'v1',
    approvedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    signature: null,
    state: 'live',
  });
}

describe('a move approval protects the demo from the stop', () => {
  it('refuses the stop claim for a running trial on the stop table that has a move approval', async () => {
    const slot = takeSlot();
    const { tenantId, demoId } = await signUpFromTrial(fx, slot, 'stop-claim-approved');
    // The approval comes first: once a stop is on record, the demo takes no approval.
    await moveApprovalFor(tenantId, demoId);
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, String(slot))).toBe(false);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
  });

  it('refuses the kill of a slot-holding trial that has a move approval', async () => {
    const { tenantId, demoId } = await signUpFromTrial(fx, takeSlot(), 'stop-kill-approved');
    await moveApprovalFor(tenantId, demoId);
    await expect(provisioner.markKilled(demoId)).rejects.toThrow(/has a move approval/);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
  });
});
