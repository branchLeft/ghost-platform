import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExtensionRefusedError } from '../src/demoLifecycle.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { endShiftSeconds } from './demoHelpers.js';
import { createFixture, type Fixture } from './helpers.js';

// The owner's extension: LIVE to EXTENDED and EXTENDED to EXTENDED, each moving
// the end of the term on by 7 days, with no limit on how many. A demo that has
// not started its term is refused and moves nothing.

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

/** A demo submitted and driven to the given state; returns its id. */
async function demoAt(to: 'CLAIMED' | 'LIVE'): Promise<string> {
  const address = `owner-${randomUUID()}@example.invalid`;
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
  if (to === 'CLAIMED') return demoId;
  await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return demoId;
}

describe('the owner extends a live demo, again and again', () => {
  it('moves a LIVE demo to EXTENDED by 7 days, and an EXTENDED demo again by 7 more', async () => {
    const demoId = await demoAt('LIVE');
    const rowsBefore = (await provisioner.history(demoId)).length;
    const once = await provisioner.extendByOwner(demoId);
    expect(once).toMatchObject({ fromState: 'LIVE', toState: 'EXTENDED', extensionDays: 7 });
    expect(await endShiftSeconds(fx.adminDb, demoId, rowsBefore, rowsBefore + 1)).toBe(
      7 * 24 * 3600
    );

    const rowsMid = (await provisioner.history(demoId)).length;
    const twice = await provisioner.extendByOwner(demoId);
    expect(twice).toMatchObject({ fromState: 'EXTENDED', toState: 'EXTENDED', extensionDays: 7 });
    expect(await endShiftSeconds(fx.adminDb, demoId, rowsMid, rowsMid + 1)).toBe(7 * 24 * 3600);
  });

  it('is not blocked by the prospect having used the one self-service extension', async () => {
    const demoId = await demoAt('LIVE');
    await provisioner.extendByOwner(demoId);
    const again = await provisioner.extendByOwner(demoId);
    expect(again.toState).toBe('EXTENDED');
  });

  it('refuses a demo whose term has not started, and moves nothing', async () => {
    const demoId = await demoAt('CLAIMED');
    const before = (await provisioner.history(demoId)).length;
    const refused = await provisioner.extendByOwner(demoId).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExtensionRefusedError);
    expect((await provisioner.history(demoId)).length).toBe(before);
  });
});
