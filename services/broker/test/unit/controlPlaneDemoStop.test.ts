import { describe, expect, it } from 'vitest';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import { stopSweepOnce, type StopStore } from '../../src/controlPlaneDemoStop.js';

/** A store holding the given stops; records every write in order. */
function fakeStop(demoIds: string[], retiredAlready: string[] = []) {
  const writes: string[] = [];
  const killed = new Set<string>();
  const retired = new Set(retiredAlready);
  let sweeping = false;
  const store: StopStore = {
    async stopRequested() {
      return demoIds.filter((id) => !killed.has(id));
    },
    async markKilled(demoId) {
      writes.push(`KILLED:${demoId}`);
      killed.add(demoId);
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
    async boundSlot() {
      return 2;
    },
  };
  return { store, writes, killed, setSweeping: (v: boolean) => (sweeping = v) };
}

function fakeBroker(reply: ResetReply, writes: string[]) {
  return {
    async reset(slot: string) {
      writes.push(`reset:${slot}`);
      return reply;
    },
  } as never;
}

describe('stop worker', () => {
  it('resets the slot, retires the address, then records KILLED, in that order', async () => {
    const { store, writes } = fakeStop(['d1']);
    const report = await stopSweepOnce({
      store,
      broker: fakeBroker('free', writes),
      slotOf: async () => '2' as never,
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('killed');
    expect(writes).toEqual(['reset:2', 'retire:abc', 'KILLED:d1']);
  });

  it('leaves the demo held, and writes nothing, when the slot does not answer free', async () => {
    const { store, writes, killed } = fakeStop(['d1']);
    const report = await stopSweepOnce({
      store,
      broker: fakeBroker('busy' as ResetReply, writes),
      slotOf: async () => '2' as never,
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('held');
    expect(killed.has('d1')).toBe(false);
    expect(writes).toEqual(['reset:2']);
  });

  it('carries on when the address was already retired by an earlier run', async () => {
    const { store, writes } = fakeStop(['d1'], ['abc']);
    const report = await stopSweepOnce({
      store,
      broker: fakeBroker('free', writes),
      slotOf: async () => '2' as never,
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('killed');
  });

  it('skips the whole pass when another sweep holds the guard', async () => {
    const { store, writes, setSweeping } = fakeStop(['d1']);
    setSweeping(true);
    const report = await stopSweepOnce({
      store,
      broker: fakeBroker('free', writes),
      slotOf: async () => '2' as never,
      log: () => {},
    });
    expect(report.skipped).toBe(true);
    expect(writes).toEqual([]);
  });
});
