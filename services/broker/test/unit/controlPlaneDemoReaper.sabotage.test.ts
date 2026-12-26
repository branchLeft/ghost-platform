/**
 * The reaper's first step, ending the demos a prospect asked to end, is proven
 * by sabotage: the same sweep runs against the real module (the demo is ended,
 * reset and recorded PURGED) and against the real source with the step removed
 * (the demo is left holding its slot).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type * as Reaper from '../../src/controlPlaneDemoReaper.js';
import * as real from '../../src/controlPlaneDemoReaper.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const STEP = '  await endRequestedDemos(deps);\n';
const SLOT = '2' as SlotName;

/** A store with one LIVE demo in term whose prospect asked to end it: it is expired only once ended. */
function store(): { store: Reaper.ReaperStore; writes: string[] } {
  const writes: string[] = [];
  let ended = false;
  return {
    writes,
    store: {
      async endRequested() {
        return ended ? [] : ['d1'];
      },
      async endAtRequest(demoId) {
        ended = true;
        writes.push(`END:${demoId}`);
      },
      async expiredTerms() {
        return ended ? [{ demoId: 'd1', state: 'EXPIRING' }] : [];
      },
      async expireIfDue() {
        return ended;
      },
      async transition(demoId, to) {
        writes.push(`${to}:${demoId}`);
      },
      async hostname() {
        return 'abc';
      },
      async retireHostname(label) {
        writes.push(`retire:${label}`);
      },
      async boundSlot() {
        return 2;
      },
      async promoteWaiting() {
        return [];
      },
      async unbindSlot() {},
      async exclusive(work) {
        return work();
      },
      async exclusiveStop(work) {
        return work();
      },
    },
  };
}

async function sweep(module: typeof Reaper): Promise<string[]> {
  const { store: s, writes } = store();
  await module.sweepOnce({
    places: 6,
    store: s,
    broker: { reset: async () => 'free' },
    slotOf: async () => SLOT,
    ping: async () => {},
    log: () => {},
  });
  return writes;
}

describe('sabotage: the reaper ends the demos a prospect asked to end', () => {
  it('ends it, resets it and records PURGED in one sweep', async () => {
    expect(await sweep(real)).toEqual(['END:d1', 'retire:abc', 'PURGED:d1']);
  });

  it('with the step removed, the demo is left holding its slot: the ending test would be red', async () => {
    const mutant = await importSabotaged<typeof Reaper>('controlPlaneDemoReaper.ts', (source) => {
      if (!source.includes(STEP)) throw new Error('sabotage target not found: update it');
      return source.replace(STEP, '');
    });
    expect(await sweep(mutant)).toEqual([]);
  });
});
