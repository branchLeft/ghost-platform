import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { demoSlotBinding, demoStateEvent } from '../../data/src/schema.js';
import { ADMITTED_DEMOS } from '../../data/src/demoStates.js';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { DEMO_CONSENT_WORDING, DEMO_EXPLAINER_WORDING } from '../src/frontdoor/demoRequestPage.js';
import { handleTrial } from '../src/frontdoor/trialRoute.js';

// The own-request queue function (migration 0055) against the real prospect
// role: a visitor sees their own place in line and the five places' taken
// flags, and any other id reads as nothing at all.
const DEMO_ZONE = 'demo.example.test';
let fixture: Fixture;
let prospect: ProspectDb;

beforeAll(async () => {
  fixture = await createFixture();
  prospect = new ProspectDb(fixture.prospect);
}, 60000);

afterAll(async () => {
  await fixture.close();
});

const addressOf = (label: string) => `${label}-${randomUUID()}@example.invalid`;

/** A request for a fresh verified address, sent as the form does; returns its demo id. */
async function request(address: string): Promise<string> {
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'other',
    consentWording: DEMO_CONSENT_WORDING,
    explainerWording: DEMO_EXPLAINER_WORDING,
  });
  return demoId;
}

/**
 * Records a demo's state (and, for a held place, its slot) as the owner; the test's own setup. Every
 * demo starts VERIFIED, as the table requires, so a later state is the second event in its chain.
 */
async function setState(demoId: string, toState: string, slot?: number): Promise<void> {
  if (toState !== 'VERIFIED') {
    await fixture.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 1,
      fromState: null,
      toState: 'VERIFIED',
    });
    await fixture.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 2,
      previousSequence: 1,
      fromState: 'VERIFIED',
      toState,
    });
  } else {
    await fixture.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: 1,
      fromState: null,
      toState,
    });
  }
  if (slot !== undefined) {
    await fixture.adminDb.insert(demoSlotBinding).values({ demoId, slot });
  }
}

/** A demo that has been waiting since `recordedAt`: its WAITING event carries that time. */
async function waitingSince(demoId: string, recordedAt: Date): Promise<void> {
  await fixture.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 1,
    fromState: null,
    toState: 'VERIFIED',
  });
  await fixture.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 2,
    previousSequence: 1,
    fromState: 'VERIFIED',
    toState: 'WAITING',
    recordedAt,
  });
}

describe('the own-request queue function', () => {
  it('returns the position and the five place states for the signed-in request', async () => {
    const address = addressOf('alone');
    const demoId = await request(address);
    const view = await prospect.ownQueue(address, demoId);
    expect(view).toBeDefined();
    expect(view?.position).toBeNull();
    expect(view?.places).toHaveLength(ADMITTED_DEMOS);
    expect(view?.places.every((taken) => taken === false)).toBe(true);
    // Only the position and the place flags come back: nothing about the visitor.
    expect(Object.keys(view ?? {}).sort()).toEqual(['places', 'position']);
  });

  it('counts a place held before its slot is bound, so a waiting visitor is not told one is free', async () => {
    // Four bound holders and one CLAIMED demo with no slot yet: admit counts five holders, so every
    // place is taken, and a waiting request must see its waiting page rather than a free place.
    for (let slot = 1; slot <= ADMITTED_DEMOS - 1; slot += 1) {
      await setState(await request(addressOf(`bound-${slot}`)), 'CLAIMED', slot);
    }
    await setState(await request(addressOf('unbound')), 'CLAIMED');
    const address = addressOf('waiting-unbound');
    const demoId = await request(address);
    await setState(demoId, 'WAITING');
    const view = await prospect.ownQueue(address, demoId);
    expect(view?.places).toEqual([true, true, true, true, true]);
  });

  it('counts a waiting request from 1 and reports every held place as taken', async () => {
    const holders: string[] = [];
    for (let slot = 1; slot <= ADMITTED_DEMOS; slot += 1) {
      const holder = await request(addressOf(`holder-${slot}`));
      await setState(holder, 'CLAIMED', slot);
      holders.push(holder);
    }
    const address = addressOf('waiting');
    const demoId = await request(address);
    await setState(demoId, 'WAITING');
    const view = await prospect.ownQueue(address, demoId);
    expect(view?.places).toEqual([true, true, true, true, true]);
    expect(view?.position).toBeGreaterThanOrEqual(1);
    expect(holders).toHaveLength(ADMITTED_DEMOS);
  });

  it('returns nothing for another visitor’s request id', async () => {
    const owner = addressOf('owner');
    const ownerDemo = await request(owner);
    const stranger = addressOf('stranger');
    await request(stranger);
    expect(await prospect.ownQueue(stranger, ownerDemo)).toBeUndefined();
    expect(await prospect.ownQueue(owner, ownerDemo)).toBeDefined();
  });

  it('returns nothing for an id that is not a demo id', async () => {
    const address = addressOf('shape');
    await request(address);
    expect(await prospect.ownQueue(address, 'not-an-id')).toBeUndefined();
  });

  it('orders the queue by when each request started waiting, not when it was submitted', async () => {
    const early = addressOf('submitted-first');
    const earlyDemo = await request(early);
    const late = addressOf('submitted-second');
    const lateDemo = await request(late);
    // The later submission started waiting first: the queue admits in that order (promoteWaiting).
    await waitingSince(lateDemo, new Date('2026-01-01T00:00:00Z'));
    await waitingSince(earlyDemo, new Date('2026-06-01T00:00:00Z'));
    const lateView = await prospect.ownQueue(late, lateDemo);
    const earlyView = await prospect.ownQueue(early, earlyDemo);
    expect(lateView?.position).toBeDefined();
    expect(earlyView?.position).toBeDefined();
    expect(lateView?.position ?? 0).toBeLessThan(earlyView?.position ?? 0);
  });
});

describe('a waiting visitor sees their own place on the trial page, end to end', () => {
  it('shows the waiting page with the request’s place once every place is taken', async () => {
    for (let slot = 1; slot <= ADMITTED_DEMOS; slot += 1) {
      await setState(await request(addressOf(`full-${slot}`)), 'CLAIMED', slot);
    }
    const address = addressOf('waiting');
    const demoId = await request(address);
    // The visitor's request is submitted (no state yet): the trial page shows no waiting page.
    const before = await handleTrial(
      { method: 'GET', verifiedAddress: address },
      { ports: prospect, now: () => new Date(), demoZone: DEMO_ZONE }
    );
    expect(before.body).not.toContain('WAITING_POSITION_LABEL');
    // The provisioner admits it to the queue: now it is waiting, behind every place taken.
    await setState(demoId, 'WAITING');
    const view = await prospect.ownQueue(address, demoId);
    expect(view?.position).toBeGreaterThanOrEqual(1);
    const after = await handleTrial(
      { method: 'GET', verifiedAddress: address },
      { ports: prospect, now: () => new Date(), demoZone: DEMO_ZONE }
    );
    expect(after.status).toBe(200);
    expect(after.body).toContain(`Your position in the queue ${view?.position ?? 0}`);
  });
});
