import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { describe, expect, it } from 'vitest';
import { runLifecyclePass } from '../../src/controlPlaneDemoLifecycle.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';

const FAILED = 'demo-failed';
const OTHER = 'demo-other';
const HELD = 'lifecycle: failed demo slot not seen free, not reset, place held for a person';

type Reading = { phase: string; healthy: boolean } | undefined;

const FREE: Reading = { phase: 'free', healthy: false };
const SERVING: Reading = { phase: 'running', healthy: true };

/** A rig in which FAILED holds a hostname and, unless `slot` is undefined, is bound to it. */
async function failedHolding(slot: number | undefined, readings: Record<string, Reading> = {}) {
  const rig = lifecycleRig([], { slots: [0, 1, 2] });
  rig.store.states.set(FAILED, 'FAILED');
  const label = await rig.store.allocateHostname(FAILED);
  if (slot !== undefined) rig.store.bindings.set(FAILED, slot);
  const resets: string[] = [];
  rig.broker.reset = async (name: SlotName) => {
    resets.push(name);
    return 'free';
  };
  rig.broker.status = async (name: SlotName) => (name in readings ? readings[name] : FREE) as never;
  return { rig, label, resets, readings };
}

describe('a failed trial whose site may have been handed to a person', () => {
  it('is never reset by a later pass, and its place stays held and logged', async () => {
    const notFree: Reading[] = [
      SERVING,
      { phase: 'running', healthy: false },
      { phase: 'error', healthy: false },
      { phase: 'preparing', healthy: false },
      undefined,
    ];
    for (const reading of notFree) {
      const { rig, resets } = await failedHolding(2, { '2': reading });
      await runLifecyclePass(rig.deps);
      expect(resets).toEqual([]);
      expect(rig.store.retired).toEqual([]);
      expect(rig.logs).toContain(HELD);
    }
  });
});

describe('a failed trial whose slot reads free', () => {
  it('releases its place, with nothing reset', async () => {
    const { rig, label, resets } = await failedHolding(2);
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual([]);
    expect(rig.store.retired).toEqual([label]);
  });

  it('is released by a later pass, once the slot has been freed', async () => {
    const { rig, label, readings } = await failedHolding(2, { '2': SERVING });
    await runLifecyclePass(rig.deps);
    expect(rig.store.retired).toEqual([]);
    readings['2'] = FREE;
    await runLifecyclePass(rig.deps);
    expect(rig.store.retired).toEqual([label]);
  });

  it('is released though an ended demo still has a binding to the same slot', async () => {
    const { rig, label } = await failedHolding(2);
    rig.store.states.set(OTHER, 'KILLED');
    rig.store.bindings.set(OTHER, 2);
    await runLifecyclePass(rig.deps);
    expect(rig.store.retired).toEqual([label]);
  });
});

describe('a failed trial with no recorded slot', () => {
  it('releases its place when every slot no demo holds reads free', async () => {
    const { rig, label, resets } = await failedHolding(undefined, { '1': SERVING });
    rig.store.states.set(OTHER, 'LIVE');
    rig.store.bindings.set(OTHER, 1);
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual([]);
    expect(rig.store.retired).toEqual([label]);
  });

  it('keeps its place while a slot no demo holds may still be running it', async () => {
    const { rig, resets } = await failedHolding(undefined, { '1': SERVING });
    await runLifecyclePass(rig.deps);
    expect(resets).toEqual([]);
    expect(rig.store.retired).toEqual([]);
    expect(rig.logs).toContain(HELD);
  });
});

describe('a status read that throws', () => {
  it("is that demo's, logged by name, and the pass still ends", async () => {
    const { rig } = await failedHolding(2);
    rig.broker.status = async () => {
      throw new Error('broker unreachable');
    };
    const report = await runLifecyclePass(rig.deps);
    expect(report.skipped).toBe(false);
    expect(rig.store.retired).toEqual([]);
    expect(rig.logs).toContain('lifecycle: failed demo not released (Error)');
  });
});
