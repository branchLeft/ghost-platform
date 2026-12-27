import { describe, expect, it } from 'vitest';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import { stopSweepOnce, type StopStore } from '../../src/controlPlaneDemoStop.js';

type State = 'LIVE' | 'EXTENDED' | 'PROMOTED' | 'KILLED';

/**
 * A store holding the given stops. `claimStop` answers as the real store does:
 * true only while the demo's latest state is LIVE or EXTENDED and its binding
 * names the slot. Every write is recorded in order.
 */
function fakeStop(
  demoIds: string[],
  opts: { state?: State; bound?: number; retired?: string[] } = {}
) {
  const writes: string[] = [];
  const state = new Map<string, State>(demoIds.map((id) => [id, opts.state ?? 'LIVE']));
  const bound = new Map<string, number>(demoIds.map((id) => [id, opts.bound ?? 2]));
  const retired = new Set(opts.retired ?? []);
  let sweeping = false;
  const store: StopStore = {
    async stopRequested() {
      return demoIds.filter((id) => state.get(id) !== 'KILLED');
    },
    async claimStop(demoId, slot) {
      writes.push(`claim:${demoId}:${slot}`);
      const s = state.get(demoId);
      return (s === 'LIVE' || s === 'EXTENDED') && String(bound.get(demoId)) === String(slot);
    },
    async markKilled(demoId) {
      writes.push(`KILLED:${demoId}`);
      state.set(demoId, 'KILLED');
    },
    async hostname() {
      return 'abc';
    },
    async retireHostname(label) {
      writes.push(`retire:${label}`);
      if (retired.has(label)) {
        throw Object.assign(new Error('retired'), { name: 'HostnameRetiredError' });
      }
      retired.add(label);
    },
    async exclusive(work) {
      if (sweeping) return undefined;
      sweeping = true;
      try {
        return await work();
      } finally {
        sweeping = false;
      }
    },
    async boundSlot(demoId) {
      return bound.get(demoId);
    },
  };
  return { store, writes, state, bound, setSweeping: (v: boolean) => (sweeping = v) };
}

function fakeBroker(reply: ResetReply, writes: string[]) {
  return {
    async reset(slot: string) {
      writes.push(`reset:${slot}`);
      return reply;
    },
  } as never;
}

const deps = (store: StopStore, broker: unknown, slot = '2') => ({
  store,
  broker: broker as never,
  slotOf: async () => slot as never,
  log: () => {},
});

describe('stop worker', () => {
  it('claims the trial, resets the slot, retires the address, then records KILLED, in that order', async () => {
    const { store, writes } = fakeStop(['d1']);
    const report = await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    expect(report.outcomes.get('d1')).toBe('killed');
    expect(writes).toEqual(['claim:d1:2', 'reset:2', 'retire:abc', 'KILLED:d1']);
  });

  it('leaves the demo held, and writes nothing after the reset, when the slot does not answer free', async () => {
    const { store, writes, state } = fakeStop(['d1']);
    const report = await stopSweepOnce(deps(store, fakeBroker('busy' as ResetReply, writes)));
    expect(report.outcomes.get('d1')).toBe('held');
    expect(state.get('d1')).toBe('LIVE');
    expect(writes).toEqual(['claim:d1:2', 'reset:2']);
  });

  it('carries on when the address was already retired by an earlier run', async () => {
    const { store, writes } = fakeStop(['d1'], { retired: ['abc'] });
    const report = await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    expect(report.outcomes.get('d1')).toBe('killed');
  });

  it('a promoted (paying) trial is never reset: the stop does nothing to its site', async () => {
    const { store, writes, state } = fakeStop(['d1'], { state: 'PROMOTED' });
    const report = await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    expect(report.outcomes.get('d1')).toBe('stale');
    expect(writes).toEqual(['claim:d1:2']);
    expect(state.get('d1')).toBe('PROMOTED');
  });

  it('a slot since reused by another demo is never reset for this stop', async () => {
    const { store, writes, bound } = fakeStop(['d1']);
    bound.set('d1', 3);
    const report = await stopSweepOnce(deps(store, fakeBroker('free', writes), '2'));
    expect(report.outcomes.get('d1')).toBe('stale');
    expect(writes).toEqual(['claim:d1:2']);
  });

  it('a repeated stop, run after the trial is KILLED, resets nothing', async () => {
    const { store, writes } = fakeStop(['d1']);
    await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    writes.length = 0;
    const again = await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    expect(again.outcomes.has('d1')).toBe(false);
    expect(writes).toEqual([]);
  });

  it('skips the whole pass when another sweep holds the guard', async () => {
    const { store, writes, setSweeping } = fakeStop(['d1']);
    setSweeping(true);
    const report = await stopSweepOnce(deps(store, fakeBroker('free', writes)));
    expect(report.skipped).toBe(true);
    expect(writes).toEqual([]);
  });
});
