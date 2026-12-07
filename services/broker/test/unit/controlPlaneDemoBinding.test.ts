import { describe, expect, it } from 'vitest';
import { provisionDemo, type LifecycleStore } from '../../src/controlPlaneDemoProvision.js';
import {
  DEMO_ID,
  SLOT,
  countingGate,
  depsFor,
  fakeStore,
  virtualClock,
} from '../helpers/demoProvisionRig.js';
import { scripted } from '../helpers/scriptedBroker.js';

// The slot binding the reaper later reads: written once, after a running
// reconcile whose echoed slot is the slot sent. A mismatch writes nothing.

function provision(store: LifecycleStore, broker: ReturnType<typeof scripted>) {
  const clock = virtualClock();
  const logs: string[] = [];
  const deps = depsFor(store, broker, countingGate(), clock, logs);
  return { result: provisionDemo(deps, DEMO_ID, SLOT), logs };
}

describe('the slot binding of a provisioned demo', () => {
  it('a reconciled demo has its slot bound, once, to the slot it was sent', async () => {
    const store = fakeStore(() => 1_700_000_100_000);
    const { result } = provision(store, scripted());
    expect(await result).toMatchObject({ state: 'LIVE' });
    expect(store.bound).toEqual([{ demoId: DEMO_ID, slot: Number(SLOT) }]);
  });

  it('a mismatched echo writes no binding, sends no reset, and is logged as an error', async () => {
    const store = fakeStore(() => 1_700_000_100_000);
    const broker = scripted({ reconcile: [{ kind: 'running', slot: '5', colour: 'a' }] });
    const { result, logs } = provision(store, broker);
    expect(await result).toMatchObject({ state: 'FAILED', reason: 'refused' });
    expect(store.bound).toEqual([]);
    expect(broker.resets).toBe(0);
    expect(logs.some((l) => l.includes('binding not written'))).toBe(true);
  });

  it('a failed binding write sends no reset, and the slot is flagged for a person', async () => {
    const base = fakeStore(() => 1_700_000_100_000);
    const store: LifecycleStore = {
      ...base,
      bindSlot: async () => {
        throw new Error('insert refused');
      },
    };
    const broker = scripted();
    const { result } = provision(store, broker);
    expect(await result).toMatchObject({
      state: 'FAILED',
      reason: 'internal',
      slotNeedsAttention: true,
    });
    expect(broker.resets).toBe(0);
  });
});
