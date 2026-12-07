import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoRequest } from '../src/schema.js';
import { fourBindings } from './boundSlotsRig.js';
import { createFixture, type Fixture } from './helpers.js';

// The lifecycle worker's two reads of what to do next: the demos that are
// CLAIMED, oldest first, and the slots that are bound. Both are read only.
let fx: Fixture;
let provisioner: ProvisionerDb;
let counter = 0;

beforeEach(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  await fx.close();
});

/** A demo with a request on file, begun at VERIFIED. */
async function begun(): Promise<string> {
  counter += 1;
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: `reads-${counter}`,
    verifiedAddress: `reads-${counter}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  return demoId;
}

async function claimed(): Promise<string> {
  const demoId = await begun();
  await provisioner.transition(demoId, 'CLAIMED');
  return demoId;
}

describe('claimedDemoIds', () => {
  it('is empty when no demo is CLAIMED', async () => {
    await begun();
    expect(await provisioner.claimedDemoIds()).toEqual([]);
  });

  it('lists the CLAIMED demos, the oldest claim first', async () => {
    const first = await claimed();
    const second = await claimed();
    const third = await claimed();
    expect(await provisioner.claimedDemoIds()).toEqual([first, second, third]);
  });

  it('orders by when the demo was claimed, not by when it began', async () => {
    const earlyBegun = await begun();
    const claimedFirst = await claimed();
    await provisioner.transition(earlyBegun, 'CLAIMED');
    expect(await provisioner.claimedDemoIds()).toEqual([claimedFirst, earlyBegun]);
  });

  it('leaves out a demo once it has moved on from CLAIMED', async () => {
    const stays = await claimed();
    const moves = await claimed();
    await provisioner.transition(moves, 'PROVISIONING');
    expect(await provisioner.claimedDemoIds()).toEqual([stays]);
    await provisioner.transition(moves, 'FAILED');
    expect(await provisioner.claimedDemoIds()).toEqual([stays]);
  });

  it('writes nothing', async () => {
    const demoId = await claimed();
    await provisioner.claimedDemoIds();
    await provisioner.claimedDemoIds();
    expect((await provisioner.history(demoId)).map((event) => event.toState)).toEqual([
      'VERIFIED',
      'CLAIMED',
    ]);
  });
});

describe('boundSlots', () => {
  it('is empty when nothing is bound', async () => {
    expect(await provisioner.boundSlots()).toEqual([]);
  });

  it('lists the slot of every binding, ascending', async () => {
    const a = await claimed();
    const b = await claimed();
    const c = await claimed();
    await provisioner.bindSlot(a, 4);
    await provisioner.bindSlot(b, 0);
    await provisioner.bindSlot(c, 2);
    expect(await provisioner.boundSlots()).toEqual([0, 2, 4]);
  });

  it('lists the slot of a demo in a slot-holding state', async () => {
    const { holdingSlot } = await fourBindings(fx, provisioner);
    expect(await provisioner.boundSlots()).toContain(holdingSlot);
  });

  it('lists the slot of a FAILED demo whose hostname is not retired: its slot is not known to be free', async () => {
    const { failedUnretiredSlot } = await fourBindings(fx, provisioner);
    expect(await provisioner.boundSlots()).toContain(failedUnretiredSlot);
  });

  it('does not list the slot of a FAILED demo whose hostname is retired: its slot was freed', async () => {
    const { failedRetiredSlot } = await fourBindings(fx, provisioner);
    expect(await provisioner.boundSlots()).not.toContain(failedRetiredSlot);
  });

  it('does not list the slot of a PURGED demo, whether or not its binding was deleted yet', async () => {
    const { purgedSlot } = await fourBindings(fx, provisioner);
    expect(await provisioner.boundSlots()).not.toContain(purgedSlot);
  });

  it('lists exactly the held slots when all four kinds are on record', async () => {
    const scenario = await fourBindings(fx, provisioner);
    expect(await provisioner.boundSlots()).toEqual([
      scenario.holdingSlot,
      scenario.failedUnretiredSlot,
    ]);
  });

  it('does not list the slot of a FAILED demo that never had a hostname', async () => {
    const demoId = await claimed();
    await provisioner.bindSlot(demoId, 4);
    await provisioner.transition(demoId, 'PROVISIONING');
    await provisioner.transition(demoId, 'FAILED');
    expect(await provisioner.boundSlots()).toEqual([]);
  });

  it('drops a slot once its PURGED demo has its binding deleted', async () => {
    const demoId = await claimed();
    await provisioner.bindSlot(demoId, 5);
    for (const to of ['PROVISIONING', 'LIVE', 'EXPIRING', 'PURGED'] as const) {
      await provisioner.transition(demoId, to);
    }
    await provisioner.unbindSlot(demoId);
    expect(await provisioner.boundSlots()).toEqual([]);
  });
});
