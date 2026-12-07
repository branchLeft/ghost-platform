import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as demoReadsModule from '../src/demoReads.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { fourBindings, type Scenario } from './boundSlotsRig.js';
import { createFixture, type Fixture } from './helpers.js';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.js';

// The slots the worker may hand out are decided by `heldSlotBindings`. Each
// part of that rule is proven by sabotage: the same four bindings are read
// through the real module (the rule holds) and through the real source with
// that one part removed (the wrong slot is offered or withheld).

const SOURCE = 'demoReads.ts';
const FAILED_CLAUSE = '.where(or(holding, failedStillHolding))';
const RETIRED_EXCLUSION = 'isNull(hostnameRetirement.retiredAt)';

type Module = typeof demoReadsModule;

let fx: Fixture;
let provisioner: ProvisionerDb;
let scenario: Scenario;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
  scenario = await fourBindings(fx, provisioner);
}, 60000);

afterAll(async () => {
  await fx.close();
  cleanupSabotageTmp();
});

async function slotsWith(from: string, to: string): Promise<number[]> {
  const module = await importSabotaged<Module>(SOURCE, from, to);
  return new ProvisionerDb(fx.provisioner).run((tx) => module.heldSlotBindings(tx));
}

describe('heldSlotBindings sabotage', () => {
  it('GREEN: the real module lists the held slot and the unretired FAILED slot only', async () => {
    expect(await provisioner.boundSlots()).toEqual([
      scenario.holdingSlot,
      scenario.failedUnretiredSlot,
    ]);
  });

  it('RED: without the FAILED clause the unretired FAILED slot is offered as free', async () => {
    const slots = await slotsWith(FAILED_CLAUSE, '.where(holding)');
    expect(slots).not.toContain(scenario.failedUnretiredSlot);
    expect(slots).toEqual([scenario.holdingSlot]);
  });

  it('RED: without the retired exclusion the freed FAILED slot is held for ever', async () => {
    const slots = await slotsWith(RETIRED_EXCLUSION, 'sql`true`');
    expect(slots).toContain(scenario.failedRetiredSlot);
  });

  it('RED: without the state filter the PURGED slot is held too', async () => {
    const slots = await slotsWith(FAILED_CLAUSE, '.where(sql`true`)');
    expect(slots).toContain(scenario.purgedSlot);
  });

  it('refuses a mutation that changes nothing', async () => {
    await expect(slotsWith('no such text', 'x')).rejects.toThrow(
      'the target must occur exactly once'
    );
  });
});
