import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { OwnerDb } from '../src/owner/index.js';
import { refusalOf, UpgradeHoldRefusedError } from '../src/upgradeHold.js';
import { demoStopRequest, demoUpgradeHold } from '../src/schema.js';
import { createFixture, signUpFromTrial, type Fixture } from './helpers.js';

// An owner's stop of a trial whose customer has an upgrade hold open is refused, both when the
// owner records it and when the stop worker rechecks it. The hold is never left open by a stop.

let fx: Fixture;
let provisioner: ProvisionerDb;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A LIVE trial of a real tenant on `slot`. */
async function trial(slot: number, name: string): Promise<{ tenantId: string; demoId: string }> {
  return signUpFromTrial(fx, slot, name);
}

/** Opens an upgrade hold on the trial, straight into the table: the hold's own trigger is what runs. */
async function openHold(tenantId: string, demoId: string): Promise<string> {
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

/** Ends an open hold: the release names its own held row, as the customer's login writes it. */
async function releaseHold(tenantId: string, demoId: string, holdId: string): Promise<void> {
  await fx.adminDb.insert(demoUpgradeHold).values({
    holdEventId: randomUUID(),
    holdId,
    demoId,
    tenantId,
    kind: 'released',
    reason: 'controller-not-recorded',
  });
}

describe('a stop of a trial held for an upgrade', () => {
  it('the owner cannot record a stop while a hold is open, and no stop row is written', async () => {
    const { tenantId, demoId } = await trial(0, 'held-stop-refused');
    await openHold(tenantId, demoId);
    const refusal = await owner.requestDemoStop(demoId).then(
      () => 'recorded',
      (error: unknown) => error
    );
    expect(refusal).toBeInstanceOf(UpgradeHoldRefusedError);
    expect((refusal as UpgradeHoldRefusedError).refusal).toBe('held');
    const rows = await fx.adminDb.select().from(demoStopRequest);
    expect(rows.some((row) => row.demoId === demoId)).toBe(false);
  });

  it('the stop worker recheck does not claim a held trial, even with a stop on record', async () => {
    const { tenantId, demoId } = await trial(1, 'held-claim-refused');
    // The hold lands first: migration 0045 refuses a hold once a stop is on record, so the stop row
    // is written after the hold. The worker's recheck must still refuse the held trial.
    await openHold(tenantId, demoId);
    await fx.adminDb.insert(demoStopRequest).values({ demoId });
    expect(await provisioner.claimStop(demoId, '1')).toBe(false);
  });

  it('is listed as held for the console, so it shows as not stoppable', async () => {
    const { tenantId, demoId } = await trial(2, 'held-listed');
    await openHold(tenantId, demoId);
    expect((await owner.heldDemoIds()).has(demoId)).toBe(true);
  });

  it('a hold opened after a stop is on record is refused, and the stop still proceeds', async () => {
    const { tenantId, demoId } = await trial(4, 'stop-then-held-refused');
    await owner.requestDemoStop(demoId);
    const refusal = await openHold(tenantId, demoId).then(
      () => undefined,
      (error: unknown) => refusalOf(error)
    );
    expect(refusal?.refusal).toBe('too-late');
    expect((await owner.heldDemoIds()).has(demoId)).toBe(false);
    expect(await provisioner.claimStop(demoId, '4')).toBe(true);
  });

  it('can be stopped once its hold is released, and the worker then claims it', async () => {
    const { tenantId, demoId } = await trial(3, 'held-released-then-stopped');
    const holdId = await openHold(tenantId, demoId);
    await releaseHold(tenantId, demoId, holdId);
    expect((await owner.heldDemoIds()).has(demoId)).toBe(false);
    await owner.requestDemoStop(demoId);
    expect(await provisioner.claimStop(demoId, '3')).toBe(true);
  });
});
