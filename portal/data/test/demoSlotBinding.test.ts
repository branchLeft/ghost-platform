import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoRequest } from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// The slot binding the reaper reads: written by the provisioner, read through
// the same role, and deleted only once its demo is PURGED.
let fx: Fixture;
let provisioner: ProvisionerDb;
let counter = 0;

const INSUFFICIENT_PRIVILEGE = '42501';

beforeEach(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  await fx.close();
});

/** A demo with a request on file, claimed and then provisioning. */
async function provisioningDemo(): Promise<string> {
  counter += 1;
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: `binding-${counter}`,
    verifiedAddress: `binding-${counter}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return demoId;
}

async function bindingRows(demoId: string): Promise<number> {
  const result = await fx.admin.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM portal.demo_slot_binding WHERE demo_id = $1',
    [demoId]
  );
  return Number(result.rows[0]!.n);
}

/** The SQLSTATE a provisioner statement is refused with, or 'ok' when it ran. */
async function provisionerOutcome(text: string): Promise<string> {
  try {
    await fx.provisioner.query(text);
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
}

describe('a reconciled demo has its slot bound', () => {
  it('writes the binding and reads back the slot it holds', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 3);
    expect(await provisioner.boundSlot(demoId)).toBe(3);
    expect(await bindingRows(demoId)).toBe(1);
  });

  it('a repeated bind of the same slot changes nothing; a different slot is refused', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 3);
    await provisioner.bindSlot(demoId, 3);
    await expect(provisioner.bindSlot(demoId, 4)).rejects.toThrow('different slot');
    expect(await provisioner.boundSlot(demoId)).toBe(3);
  });

  it('a demo with no binding answers no slot', async () => {
    const demoId = await provisioningDemo();
    expect(await provisioner.boundSlot(demoId)).toBeUndefined();
  });
});

describe('the binding is deleted only after the demo is PURGED', () => {
  it('keeps the binding while the demo is LIVE', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 1);
    await provisioner.unbindSlot(demoId);
    expect(await provisioner.boundSlot(demoId)).toBe(1);
  });

  it('removes the binding once the demo is PURGED', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 1);
    await provisioner.transition(demoId, 'EXPIRING');
    await provisioner.transition(demoId, 'PURGED');
    await provisioner.unbindSlot(demoId);
    expect(await provisioner.boundSlot(demoId)).toBeUndefined();
  });
});

describe('the provisioner role holds only what the manifest grants', () => {
  it('cannot update a binding, insert a column it was not given, or delete a row of another table', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 2);
    expect(
      await provisionerOutcome(
        `UPDATE portal.demo_slot_binding SET slot = 5 WHERE demo_id = '${demoId}'`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await provisionerOutcome(
        `INSERT INTO portal.demo_slot_binding (demo_id, slot, bound_at) VALUES ('${randomUUID()}', 0, now())`
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await provisionerOutcome(`DELETE FROM portal.demo_state_event`)).toBe(
      INSUFFICIENT_PRIVILEGE
    );
    expect(await provisionerOutcome(`SELECT 1 FROM portal.tenant_history LIMIT 1`)).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });
});
