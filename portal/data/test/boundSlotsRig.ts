import { randomUUID } from 'node:crypto';
import type { ProvisionerDb } from '../src/provisioner/index.js';
import { demoRequest } from '../src/schema.js';
import type { Fixture } from './helpers.js';

let counter = 0;

/** A demo with a request on file, begun at VERIFIED and then CLAIMED. */
export async function claimedDemo(fx: Fixture, provisioner: ProvisionerDb): Promise<string> {
  counter += 1;
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: `bound-slots-${counter}`,
    verifiedAddress: `bound-slots-${counter}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  return demoId;
}

/** The four kinds of binding the worker must tell apart, each on its own slot. */
export interface Scenario {
  readonly holdingSlot: number;
  readonly failedUnretiredSlot: number;
  readonly failedRetiredSlot: number;
  readonly purgedSlot: number;
}

/**
 * A LIVE demo, a FAILED demo whose hostname is still unretired (its slot is not
 * known to be free), a FAILED demo whose hostname is retired (its slot was freed)
 * and a PURGED demo whose binding is still on record, each bound to its own slot.
 */
export async function fourBindings(fx: Fixture, provisioner: ProvisionerDb): Promise<Scenario> {
  const scenario: Scenario = {
    holdingSlot: 0,
    failedUnretiredSlot: 1,
    failedRetiredSlot: 2,
    purgedSlot: 3,
  };

  const live = await claimedDemo(fx, provisioner);
  await provisioner.allocateHostname(live);
  await provisioner.bindSlot(live, scenario.holdingSlot);
  await provisioner.transition(live, 'PROVISIONING');
  await provisioner.transition(live, 'LIVE');

  const unretired = await claimedDemo(fx, provisioner);
  await provisioner.allocateHostname(unretired);
  await provisioner.bindSlot(unretired, scenario.failedUnretiredSlot);
  await provisioner.transition(unretired, 'PROVISIONING');
  await provisioner.transition(unretired, 'FAILED');

  const retired = await claimedDemo(fx, provisioner);
  const label = await provisioner.allocateHostname(retired);
  await provisioner.bindSlot(retired, scenario.failedRetiredSlot);
  await provisioner.transition(retired, 'PROVISIONING');
  await provisioner.transition(retired, 'FAILED');
  await provisioner.retireHostname(label);

  const purged = await claimedDemo(fx, provisioner);
  await provisioner.allocateHostname(purged);
  await provisioner.bindSlot(purged, scenario.purgedSlot);
  for (const to of ['PROVISIONING', 'LIVE', 'EXPIRING', 'PURGED'] as const) {
    await provisioner.transition(purged, to);
  }
  return scenario;
}
