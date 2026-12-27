/**
 * The stop worker's two gates are proven by sabotage: the same sweep runs
 * against the real module (the slot is reset, the demo is recorded KILLED) and
 * against the real source with one gate removed (the expectation that depends
 * on that gate must go red).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type * as Stop from '../../src/controlPlaneDemoStop.js';
import * as real from '../../src/controlPlaneDemoStop.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const CLAIM_GATE = 'if (!(await store.claimStop(demoId, slot))) {';
const FREE_GATE = "if (reply !== 'free') {";

/** A store with one stop on record for `demoId`; `claimed` is what the atomic recheck answers. */
function store(demoId: string, claimed: boolean): { store: Stop.StopStore; writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    store: {
      async stopRequested() {
        return [demoId];
      },
      async claimStop() {
        writes.push('claim');
        return claimed;
      },
      async markKilled(id) {
        writes.push(`KILLED:${id}`);
      },
      async hostname() {
        return null;
      },
      async retireHostname(label) {
        writes.push(`retire:${label}`);
      },
      async exclusive(work) {
        return work();
      },
      async boundSlot() {
        return 2;
      },
    },
  };
}

/**
 * The expectation, run against a broken copy, must fail with `mechanism` in its
 * message: a crash or a setup error does not match and so fails the test.
 */
async function goesRed(mechanism: RegExp, check: () => Promise<void>): Promise<void> {
  await expect(check(), 'the broken copy must turn its expectation red').rejects.toThrow(mechanism);
}

async function sweep(
  module: typeof Stop,
  demoId: string,
  claimed: boolean,
  reply: string
): Promise<{ writes: string[]; resets: string[] }> {
  const { store: s, writes } = store(demoId, claimed);
  const resets: string[] = [];
  await module.stopSweepOnce({
    store: s,
    broker: {
      reset: async (slot) => {
        resets.push(String(slot));
        writes.push(`reset:${slot}`);
        return reply as 'free';
      },
    } as Stop.StopDeps['broker'],
    slotOf: async () => '2' as SlotName,
    log: () => {},
  });
  return { writes, resets };
}

describe('sabotage: the stop worker claims a stop before it resets, and kills only after a free answer', () => {
  it('a stop on the store: claimed, reset free, then KILLED', async () => {
    expect(await sweep(real, 'd1', true, 'free')).toEqual({
      writes: ['claim', 'reset:2', 'KILLED:d1'],
      resets: ['2'],
    });
  });

  it('with the claim gate removed, a stale stop is reset: the stale-stop test would be red', async () => {
    const mutant = await importSabotaged<typeof Stop>('controlPlaneDemoStop.ts', (source) => {
      if (!source.includes(CLAIM_GATE)) throw new Error('sabotage target not found: update it');
      return source.replace(CLAIM_GATE, 'if (false) {');
    });
    await goesRed(/claim before reset: a stale stop must not reset a slot/, async () => {
      for (const demoId of ['d-stale-1', 'd-stale-2']) {
        const result = await sweep(mutant, demoId, false, 'free');
        expect(result.resets, 'claim before reset: a stale stop must not reset a slot').toEqual([]);
      }
    });
  });

  it('with the free gate removed, a reset that does not answer free still records KILLED: the held-slot test would be red', async () => {
    const mutant = await importSabotaged<typeof Stop>('controlPlaneDemoStop.ts', (source) => {
      if (!source.includes(FREE_GATE)) throw new Error('sabotage target not found: update it');
      return source.replace(FREE_GATE, 'if (false) {');
    });
    await goesRed(/reset answered free before KILLED/, async () => {
      for (const reply of ['held', 'failed']) {
        const result = await sweep(mutant, `d-${reply}`, true, reply);
        expect(
          result.writes.filter((w) => w.startsWith('KILLED')),
          'reset answered free before KILLED: a slot not answering free must not be recorded KILLED'
        ).toEqual([]);
      }
    });
  });
});
