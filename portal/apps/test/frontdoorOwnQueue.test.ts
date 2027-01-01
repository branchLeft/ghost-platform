import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { demoRequest, demoSlotBinding, demoStateEvent } from '../../data/src/schema.js';
import { ADMITTED_DEMOS } from '../../data/src/demoStates.js';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import {
  DEMO_CONSENT_WORDING,
  DEMO_EXPLAINER_WORDING,
} from '../src/frontdoor/demoRequestPage.js';
import { handleDemoRequest } from '../src/frontdoor/demoRequestRoute.js';
import { renderWaitingPage, type PlaceInput } from '../src/frontdoor/waitingPage.js';

// The own-request queue function (migration 0057) against the real prospect
// role: a visitor sees their own place in line and the five places' taken
// flags, and any other id reads as nothing at all.
let fixture: Fixture;
let prospect: ProspectDb;

const CHOICES = {
  themes: [],
  fonts: [],
  outletTypes: [{ slug: 'other', label: 'OUTLET_OTHER' }],
  platforms: [{ slug: 'other', label: 'PLATFORM_OTHER' }],
  logos: false,
};
const NO_LOGO = { verdicts: { getVerdict: () => Promise.resolve(undefined) } };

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

/** Records a demo's state (and, for a held place, its slot) as the owner; the test's own setup. */
async function setState(demoId: string, toState: string, slot?: number): Promise<void> {
  await fixture.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 1,
    fromState: null,
    toState,
  });
  if (slot !== undefined) {
    await fixture.adminDb.insert(demoSlotBinding).values({ demoId, slot });
  }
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
});

describe('the route shows the waiting page when every place is taken', () => {
  const FORM = {
    go: 'send',
    publicationName: 'PUBLICATION_NAME',
    outletType: 'other',
    newToGhost: 'no',
    consent: 'yes',
  };

  it('renders the waiting page with the position when all five places are taken', async () => {
    const address = addressOf('route');
    const response = await handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: `subject-of-${address}`,
        verifiedAddress: address,
        fields: FORM,
      },
      {
        ports: {
          submit: () => Promise.resolve({ demoId: randomUUID() }),
          ownQueue: () =>
            Promise.resolve({ position: 3, places: [true, true, true, true, true] }),
        },
        choices: CHOICES,
        logo: NO_LOGO,
      }
    );
    expect(response.status).toBe(200);
    const opaque: PlaceInput = { kind: 'opaque' };
    expect(response.body).toBe(
      renderWaitingPage({ position: 3, places: [opaque, opaque, opaque, opaque, opaque], now: new Date() })
    );
    expect(response.body).toContain('WAITING_POSITION_LABEL 3');
  });

  it('keeps the plain receipt while a place is free', async () => {
    const address = addressOf('free');
    const response = await handleDemoRequest(
      {
        method: 'POST',
        verifiedSubject: `subject-of-${address}`,
        verifiedAddress: address,
        fields: FORM,
      },
      {
        ports: {
          submit: () => Promise.resolve({ demoId: randomUUID() }),
          ownQueue: () =>
            Promise.resolve({ position: 3, places: [true, true, true, true, false] }),
        },
        choices: CHOICES,
        logo: NO_LOGO,
      }
    );
    expect(response.body).not.toContain('WAITING_POSITION_LABEL');
  });
});
