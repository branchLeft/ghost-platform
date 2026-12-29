import { randomUUID } from 'node:crypto';
import { count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { demoRequest, demoSlotBinding, demoStateEvent, tenantHistory } from '../src/schema.js';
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
    outletType: 'local-news',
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
  const [row] = await fx.adminDb
    .select({ n: count() })
    .from(demoSlotBinding)
    .where(eq(demoSlotBinding.demoId, demoId));
  return Number(row?.n ?? 0);
}

/** The SQLSTATE the database refused a statement with, or 'ok' when it ran. */
async function outcomeOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return cause?.code ?? (error as { code?: string }).code ?? 'unknown';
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

  it('boundBinding returns the slot and the time it was bound', async () => {
    const demoId = await provisioningDemo();
    const before = Date.now();
    await provisioner.bindSlot(demoId, 5);
    const binding = await provisioner.boundBinding(demoId);
    expect(binding?.slot).toBe(5);
    expect(binding?.boundAt).toBeInstanceOf(Date);
    expect(binding?.boundAt.getTime() ?? 0).toBeGreaterThanOrEqual(before - 1000);
  });

  it('boundBinding answers undefined for a demo with no binding', async () => {
    const demoId = await provisioningDemo();
    expect(await provisioner.boundBinding(demoId)).toBeUndefined();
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
  it('cannot update a binding, insert a column it was not given, or delete or read another table', async () => {
    const demoId = await provisioningDemo();
    await provisioner.bindSlot(demoId, 2);
    const asProvisioner = drizzle(fx.provisioner);
    expect(
      await outcomeOf(() =>
        asProvisioner
          .update(demoSlotBinding)
          .set({ slot: 5 })
          .where(eq(demoSlotBinding.demoId, demoId))
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await outcomeOf(() =>
        asProvisioner
          .insert(demoSlotBinding)
          .values({ demoId: randomUUID(), slot: 0, boundAt: new Date() })
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await outcomeOf(() => asProvisioner.delete(demoStateEvent))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
    expect(await outcomeOf(() => asProvisioner.select().from(tenantHistory).limit(1))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });
});
