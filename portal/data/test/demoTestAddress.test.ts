import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADMITTED_DEMOS,
  TEST_ADDRESS_FREE_SLOTS,
  type Admission,
  type DemoState,
} from '../src/demoLifecycle.js';
import { DemoRequestExistsError, type DemoRequestInput } from '../src/demoRequest.js';
import { ProspectDb, isReservedTestAddress } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoRequest } from '../src/schema.js';
import { createFixture, rejection, type Fixture } from './helpers.js';

// The reserved test address class (`.invalid`): one predicate, and the two
// differences it makes. Admission holds a test request back unless two slots
// are free and nobody waits, and never queues it. An address whose demo was
// PURGED may request again only when it is in the class.

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

beforeEach(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  await fx.close();
});

function request(address: string): DemoRequestInput {
  return {
    verifiedSubject: `subject-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  };
}

const prospectAddress = (): string => `prospect-${randomUUID()}@example.test`;
const testAddress = (): string => `journey-${randomUUID()}@example.invalid`;

/** A request from `address`, begun and admitted; returns the demo and what admission said. */
async function arrive(address: string): Promise<{ demoId: string; admission: Admission }> {
  const { demoId } = await prospect.submit(request(address));
  await provisioner.beginDemo(demoId);
  return { demoId, admission: await provisioner.admit(demoId) };
}

/** `count` prospects take a slot each and are left CLAIMED. */
async function hold(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n += 1) {
    const { demoId, admission } = await arrive(prospectAddress());
    expect(admission.state).toBe('CLAIMED');
    ids.push(demoId);
  }
  return ids;
}

async function moveOn(demoId: string, steps: readonly DemoState[]): Promise<void> {
  for (const step of steps) await provisioner.transition(demoId, step);
}

const openClaim = async (demoId: string): Promise<boolean | undefined> =>
  (
    await fx.adminDb
      .select({ claimOpen: demoRequest.claimOpen })
      .from(demoRequest)
      .where(eq(demoRequest.demoId, demoId))
  )[0]?.claimOpen;

describe('isReservedTestAddress', () => {
  it.each(['journey@example.invalid', 'a@b.c.invalid', 'a@EXAMPLE.INVALID', 'a+tag@x.invalid'])(
    'holds %s in the class',
    (address) => {
      expect(isReservedTestAddress(address)).toBe(true);
    }
  );

  it.each([
    'a@example.test',
    'a@example.com',
    'a@invalid.com',
    'a@example.invalid.com',
    'a@example.invalid.',
    'a@.invalid',
    'a@invalid',
    '@example.invalid',
    'a@b@example.invalid',
    'example.invalid',
    '',
  ])('keeps %s out of the class', (address) => {
    expect(isReservedTestAddress(address)).toBe(false);
  });
});

describe('admission of a reserved test address', () => {
  it('is given a slot when at least two slots are free and nobody waits', async () => {
    await hold(ADMITTED_DEMOS - TEST_ADDRESS_FREE_SLOTS);
    const { admission } = await arrive(testAddress());
    expect(admission.state).toBe('CLAIMED');
    expect(admission.queuePosition).toBeNull();
  });

  it('is held back with one slot free: still VERIFIED, not queued, and the next prospect gets the last slot', async () => {
    await hold(ADMITTED_DEMOS - 1);
    const test = await arrive(testAddress());
    expect(test.admission.state).toBe('HELD_BACK');
    expect(test.admission.queuePosition).toBeNull();
    expect(test.admission.event).toMatchObject({ toState: 'VERIFIED' });
    expect((await provisioner.currentState(test.demoId))?.toState).toBe('VERIFIED');
    const next = await arrive(prospectAddress());
    expect(next.admission.state).toBe('CLAIMED');
  });

  it('is held back with every slot held, and is never put on the waiting list', async () => {
    await hold(ADMITTED_DEMOS);
    const test = await arrive(testAddress());
    expect(test.admission.state).toBe('HELD_BACK');
    expect((await provisioner.currentState(test.demoId))?.toState).toBe('VERIFIED');
    // A prospect in the same position does wait, first in line.
    const waiting = await arrive(prospectAddress());
    expect(waiting.admission).toMatchObject({ state: 'WAITING', queuePosition: 1 });
  });

  it('is held back, not queued, while a prospect waits, even with two or more slots free', async () => {
    const held = await hold(ADMITTED_DEMOS);
    const waiting = await arrive(prospectAddress());
    expect(waiting.admission.state).toBe('WAITING');
    for (const demoId of held.slice(0, 3)) await moveOn(demoId, ['KILLED']);
    const test = await arrive(testAddress());
    expect(test.admission.state).toBe('HELD_BACK');
  });

  it('is decided again on a later pass: the held-back demo is admitted once two slots are free', async () => {
    const held = await hold(ADMITTED_DEMOS - 1);
    const test = await arrive(testAddress());
    expect(test.admission.state).toBe('HELD_BACK');
    await moveOn(held[0]!, ['KILLED']);
    const again = await provisioner.admit(test.demoId);
    expect(again.state).toBe('CLAIMED');
  });

  it('control: a prospect address takes the last free slot exactly as before', async () => {
    await hold(ADMITTED_DEMOS - 1);
    const { admission } = await arrive(prospectAddress());
    expect(admission.state).toBe('CLAIMED');
  });
});

describe('an address whose demo was PURGED', () => {
  const PURGED_PATH: readonly DemoState[] = [
    'CLAIMED',
    'PROVISIONING',
    'LIVE',
    'EXPIRING',
    'PURGED',
  ];

  it('may request again when it is a reserved test address: the claim reopens at PURGED and not before', async () => {
    const address = testAddress();
    const { demoId } = await prospect.submit(request(address));
    await provisioner.beginDemo(demoId);
    await moveOn(demoId, PURGED_PATH.slice(0, -1));
    expect(await openClaim(demoId)).toBe(true);
    await expect(prospect.submit(request(address))).rejects.toThrow(DemoRequestExistsError);
    await provisioner.transition(demoId, 'PURGED');
    expect(await openClaim(demoId)).toBe(false);
    const second = await prospect.submit(request(address));
    expect(second.demoId).not.toBe(demoId);
    expect(await openClaim(second.demoId)).toBe(true);
  });

  it('control: any other address stays refused after PURGED, as the re-demo ruling holds', async () => {
    const address = prospectAddress();
    const { demoId } = await prospect.submit(request(address));
    await provisioner.beginDemo(demoId);
    await moveOn(demoId, PURGED_PATH);
    expect(await openClaim(demoId)).toBe(true);
    const error = await rejection(prospect.submit(request(address)));
    expect(error).toBeInstanceOf(DemoRequestExistsError);
  });

  it('keeps a reserved test address refused after an ending that is not PURGED or FAILED', async () => {
    const address = testAddress();
    const { demoId } = await prospect.submit(request(address));
    await provisioner.beginDemo(demoId);
    await moveOn(demoId, ['CLAIMED', 'KILLED']);
    expect(await openClaim(demoId)).toBe(true);
    const error = await rejection(prospect.submit(request(address)));
    expect(error).toBeInstanceOf(DemoRequestExistsError);
  });
});
