import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { describe, expect, it } from 'vitest';
import { runLifecyclePass } from '../../src/controlPlaneDemoLifecycle.js';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';

const FAILED = 'demo-failed';
const OTHER = 'demo-other';

/** A rig in which FAILED holds slot 2 under hostname `label`, and each reset is answered by `reply`. */
async function failedHolding(reply: ResetReply | ((slot: string) => ResetReply)) {
  const rig = lifecycleRig([], { slots: [0, 1, 2] });
  rig.store.states.set(FAILED, 'FAILED');
  const label = await rig.store.allocateHostname(FAILED);
  rig.store.bindings.set(FAILED, 2);
  const resets: string[] = [];
  rig.broker.reset = async (slot: SlotName) => {
    resets.push(slot);
    return typeof reply === 'function' ? reply(slot) : reply;
  };
  return { rig, label, resets };
}

describe('a failed trial that still holds its hostname', () => {
  it('releases its place once its slot resets free: the slot is reset, the hostname retired', async () => {
    const { rig, label, resets } = await failedHolding('free');
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual(['2']);
    expect(rig.store.retired).toEqual([label]);
    expect(rig.store.states.get(FAILED)).toBe('FAILED');
  });

  it('is left holding its place, and its hostname unretired, when the reset does not answer free', async () => {
    for (const reply of ['locked', 'refused', 'unanswered'] as const) {
      const { rig, resets } = await failedHolding(reply);
      await runLifecyclePass(rig.deps);
      expect(resets).toEqual(['2']);
      expect(rig.store.retired).toEqual([]);
      expect(await rig.store.failedHoldings()).toHaveLength(1);
      expect(rig.logs).toContain(
        `lifecycle: failed demo slot reset answered ${reply}, held for the next pass`
      );
    }
  });

  it('is retried by a later pass, and released only when that reset answers free', async () => {
    let answer: ResetReply = 'locked';
    const { rig, label, resets } = await failedHolding(() => answer);
    await runLifecyclePass(rig.deps);
    expect(rig.store.retired).toEqual([]);
    answer = 'free';
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual(['2', '2']);
    expect(rig.store.retired).toEqual([label]);
  });

  it('is never reset when its slot is now held by another demo as well: a late retry cannot wipe another trial', async () => {
    const { rig, resets } = await failedHolding('free');
    rig.store.states.set(OTHER, 'LIVE');
    rig.store.bindings.set(OTHER, 2);
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual([]);
    expect(rig.store.retired).toEqual([]);
    expect(rig.logs).toContain('lifecycle: failed demo slot is no longer its own, not reset');
  });

  it('with no recorded slot, is left alone: nothing is reset and the hostname stays', async () => {
    const { rig, resets } = await failedHolding('free');
    rig.store.bindings.delete(FAILED);
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual([]);
    expect(rig.store.retired).toEqual([]);
  });

  it("a reset that throws is that demo's, logged by name, and the pass still ends", async () => {
    const { rig, resets } = await failedHolding('free');
    rig.broker.reset = async (slot: SlotName) => {
      resets.push(slot);
      throw new Error('broker unreachable');
    };
    const report = await runLifecyclePass(rig.deps);
    expect(report.skipped).toBe(false);
    expect(rig.store.retired).toEqual([]);
    expect(rig.logs).toContain('lifecycle: failed demo not released (Error)');
  });
});
