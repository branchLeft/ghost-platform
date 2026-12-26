import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControllerFactStore } from '../src/controllerFactStore.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The worker's reads of the controller's facts, against a real database built by the
// repository's migrations. The worker's login is a member of portal_provisioner alone,
// and the controller's login of portal_controller alone, so each store runs as it does
// in production.

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

const uniqueLabel = (): string => `fx${randomUUID().replace(/-/g, '').slice(0, 20)}`;

describe('ControllerFactStore.nameStates', () => {
  it('the latest fact for a name wins: a name withdrawn after it was published reads withdrawn', async () => {
    const controller = new ControllerFactStore(fx.controller);
    const label = uniqueLabel();
    await controller.record({ kind: 'name_published', hostname: label });
    await controller.record({ kind: 'name_withdrawn', hostname: label });
    const states = await new ControllerFactStore(fx.provisioner).nameStates();
    expect(states.get(label)).toBe('withdrawn');
  });

  it('a name published again after it was withdrawn reads published, not withdrawn', async () => {
    const controller = new ControllerFactStore(fx.controller);
    const label = uniqueLabel();
    await controller.record({ kind: 'name_withdrawn', hostname: label });
    await controller.record({ kind: 'name_published', hostname: label });
    const states = await new ControllerFactStore(fx.provisioner).nameStates();
    expect(states.get(label)).toBe('published');
  });

  it('a name with no fact is absent from the map', async () => {
    const label = uniqueLabel();
    const states = await new ControllerFactStore(fx.provisioner).nameStates();
    expect(states.has(label)).toBe(false);
  });
});

describe('ProvisionerDb.demosBoundToSlot', () => {
  it('names the demo bound to a slot, and no other', async () => {
    const prospect = new ProspectDb(fx.prospect);
    const { demoId } = await prospect.submit({
      verifiedSubject: `subject-${randomUUID()}`,
      verifiedAddress: `slot-${randomUUID().slice(0, 8)}@example.invalid`,
      publicationName: 'PUBLICATION_NAME',
      newToGhost: false,
      outletType: 'local-news',
      consentWording: 'CONSENT_CONTACT_WORDING',
      explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
    });
    await provisioner.beginDemo(demoId);
    await provisioner.transition(demoId, 'CLAIMED');
    await provisioner.allocateHostname(demoId);
    await provisioner.transition(demoId, 'PROVISIONING');
    // Migration 0028 allows slots 0 to 5; no other case in this file binds one.
    const slot = 3;
    await provisioner.bindSlot(demoId, slot);
    expect(await provisioner.demosBoundToSlot(slot)).toEqual([demoId]);
    expect(await provisioner.demosBoundToSlot(slot + 1)).not.toContain(demoId);
  });
});
