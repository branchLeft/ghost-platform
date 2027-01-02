import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { claimedDemo } from './boundSlotsRig.js';
import { createFixture, type Fixture } from './helpers.js';

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('failedHoldings', () => {
  it('lists a FAILED demo whose hostname is unretired, and drops it once retired', async () => {
    const demoId = await claimedDemo(fx, provisioner);
    const label = await provisioner.allocateHostname(demoId);
    await provisioner.bindSlot(demoId, 4);
    await provisioner.transition(demoId, 'PROVISIONING');
    await provisioner.transition(demoId, 'FAILED');

    expect(await provisioner.failedHoldings()).toContainEqual({ demoId, label });

    await provisioner.retireHostname(label);
    expect(await provisioner.failedHoldings()).not.toContainEqual({ demoId, label });
  });

  it('does not list a LIVE demo that holds a hostname', async () => {
    const demoId = await claimedDemo(fx, provisioner);
    const label = await provisioner.allocateHostname(demoId);
    await provisioner.bindSlot(demoId, 5);
    await provisioner.transition(demoId, 'PROVISIONING');
    await provisioner.transition(demoId, 'LIVE');

    expect((await provisioner.failedHoldings()).map((row) => row.label)).not.toContain(label);
  });
});
