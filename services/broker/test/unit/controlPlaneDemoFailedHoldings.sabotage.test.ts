/**
 * The rule that only a free slot releases a place, proven by sabotage: removed
 * from a copy of the real module (RED: a running site loses its place), then
 * the real module (GREEN: it does not).
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/controlPlaneDemoLifecycle.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const FREE_GUARD = 'if (!free) {';

/** What a pass retires for a failed trial bound to a slot that is still running. */
async function retiredWhileRunning(mod: typeof real): Promise<readonly string[]> {
  const rig = lifecycleRig([], { slots: [0, 1, 2] });
  rig.store.states.set('demo-failed', 'FAILED');
  await rig.store.allocateHostname('demo-failed');
  rig.store.bindings.set('demo-failed', 2);
  rig.broker.status = async () => ({ phase: 'running', healthy: true });
  await mod.runLifecyclePass(rig.deps);
  return rig.store.retired;
}

describe('a slot that does not read free never releases the place', () => {
  it('RED: with the guard removed, a running site has its hostname retired', async () => {
    const mod = await importSabotaged<typeof real>('controlPlaneDemoLifecycle.ts', (source) => {
      if (!source.includes(FREE_GUARD)) {
        throw new Error('sabotage target not found in controlPlaneDemoLifecycle.ts: update it');
      }
      return source.split(FREE_GUARD).join('if (false) {');
    });
    expect(await retiredWhileRunning(mod)).toHaveLength(1);
  });

  it('GREEN: the real pass keeps it held', async () => {
    expect(await retiredWhileRunning(real)).toEqual([]);
  });
});
