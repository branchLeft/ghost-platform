/**
 * Each safety rule of the failed-holdings retry is proven by sabotage: the same
 * scenario runs against a copy of the real module with one rule removed (RED:
 * the harm happens) and then against the real module (GREEN: it does not).
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import * as real from '../../src/controlPlaneDemoLifecycle.js';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

type Module = typeof real;

/** The real module with one exact line of source replaced; the target must exist, or the sabotage is stale. */
async function sabotaged(target: string, replacement: string): Promise<Module> {
  return importSabotaged<Module>('controlPlaneDemoLifecycle.ts', (source) => {
    if (!source.includes(target)) {
      throw new Error('sabotage target not found in controlPlaneDemoLifecycle.ts: update it');
    }
    return source.split(target).join(replacement);
  });
}

const FAILED = 'demo-failed';
const OTHER = 'demo-other';

const CLEAN_ANSWER_GUARD = "if (reply !== 'free') {";
const OWNERSHIP_GUARD = 'if (holders.length !== 1 || holders[0] !== demoId) {';

/** A failed trial holding slot 2, whose reset answers `reply`; `sharedWith` binds another demo to the same slot. */
async function scenario(mod: Module, reply: ResetReply, sharedWith?: string) {
  const rig = lifecycleRig([], { slots: [0, 1, 2] });
  rig.store.states.set(FAILED, 'FAILED');
  const label = await rig.store.allocateHostname(FAILED);
  rig.store.bindings.set(FAILED, 2);
  if (sharedWith !== undefined) {
    rig.store.states.set(sharedWith, 'LIVE');
    rig.store.bindings.set(sharedWith, 2);
  }
  const resets: string[] = [];
  rig.broker.reset = async (slot: SlotName) => {
    resets.push(slot);
    return reply;
  };
  await mod.runLifecyclePass(rig.deps);
  return { resets, retired: rig.store.retired, label };
}

describe('a reset that does not answer clean never releases the place', () => {
  it('RED: with the clean-answer guard removed, a held reset retires the hostname and frees the place', async () => {
    const mod = await sabotaged(CLEAN_ANSWER_GUARD, 'if (false) {');
    const { retired, label } = await scenario(mod, 'locked');
    expect(retired).toEqual([label]);
  });

  it('GREEN: the real pass keeps the hostname held when the reset answers locked', async () => {
    const { resets, retired } = await scenario(real, 'locked');
    expect(resets).toEqual(['2']);
    expect(retired).toEqual([]);
  });
});

describe('a reset never touches a slot that is not the failed trial\'s own', () => {
  it('RED: with the ownership guard removed, a slot another demo now holds is reset', async () => {
    const mod = await sabotaged(OWNERSHIP_GUARD, 'if (false) {');
    const { resets, retired } = await scenario(mod, 'free', OTHER);
    expect(resets).toEqual(['2']);
    expect(retired.length).toBe(1);
  });

  it('GREEN: the real pass never resets or retires when another demo holds the same slot', async () => {
    const { resets, retired } = await scenario(real, 'free', OTHER);
    expect(resets).toEqual([]);
    expect(retired).toEqual([]);
  });
});
