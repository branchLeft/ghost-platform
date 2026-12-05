import { describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import {
  slotOfBinding,
  sweepOnce,
  type ExpiredTerm,
  type ReaperStore,
} from '../../src/controlPlaneDemoReaper.js';

/** A store that holds the given expired terms and records every write in order. */
function fakeStore(
  terms: ExpiredTerm[],
  hostnames: Record<string, string | null> = {},
  bindings: Map<string, number> = new Map(terms.map((t) => [t.demoId, 2]))
) {
  const writes: string[] = [];
  const retired = new Set<string>();
  const state = new Map(terms.map((t) => [t.demoId, t.state]));
  const store: ReaperStore = {
    async expiredTerms() {
      return terms.filter((t) => state.has(t.demoId));
    },
    async transition(demoId, to) {
      writes.push(`${to}:${demoId}`);
      state.set(demoId, to);
    },
    async hostname(demoId) {
      return hostnames[demoId] ?? 'abc';
    },
    async retireHostname(label) {
      writes.push(`retire:${label}`);
      if (retired.has(label)) {
        const error = new Error('that hostname is already retired');
        error.name = 'HostnameRetiredError';
        throw error;
      }
      retired.add(label);
    },
    async boundSlot(demoId) {
      return bindings.get(demoId);
    },
    async unbindSlot(demoId) {
      writes.push(`unbind:${demoId}`);
      bindings.delete(demoId);
    },
  };
  return { store, writes, state, bindings };
}

function fakeBroker(reply: ResetReply) {
  const slots: string[] = [];
  return {
    slots,
    broker: {
      async reset(slot: SlotName) {
        slots.push(slot);
        return reply;
      },
    },
  };
}

const EXPIRED: ExpiredTerm = { demoId: 'd1', state: 'LIVE' };
const SLOT = '2' as SlotName;

describe('the demo reaper sweep', () => {
  it('an expired lease is reset, its hostname retired and it is recorded PURGED in one sweep', async () => {
    const { store, writes } = fakeStore([EXPIRED]);
    const { slots, broker } = fakeBroker('free');
    const logs: string[] = [];
    let pings = 0;
    const report = await sweepOnce({
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {
        pings += 1;
      },
      log: (line) => logs.push(line),
    });
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(slots).toEqual([SLOT]);
    expect(writes).toEqual(['EXPIRING:d1', 'retire:abc', 'PURGED:d1', 'unbind:d1']);
    expect(pings).toBe(1);
  });

  it('a lease in term is untouched: it is not offered to the reaper, so nothing is written', async () => {
    const { store, writes } = fakeStore([]);
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.size).toBe(0);
    expect(slots).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('a reset that ends error (refused) does not retire, and the demo is not PURGED', async () => {
    const { store, writes, state } = fakeStore([EXPIRED]);
    const { broker } = fakeBroker('refused');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('held');
    expect(writes).toEqual(['EXPIRING:d1']);
    expect(state.get('d1')).toBe('EXPIRING');
  });

  it.each(['locked', 'unanswered'] as const)(
    'a reset that answers %s is held, not retired',
    async (reply) => {
      const { store, writes } = fakeStore([{ demoId: 'd1', state: 'EXPIRING' }]);
      const { broker } = fakeBroker(reply);
      const report = await sweepOnce({
        store,
        broker,
        slotOf: async () => SLOT,
        ping: async () => {},
        log: () => {},
      });
      expect(report.outcomes.get('d1')).toBe('held');
      expect(writes).toEqual([]);
    }
  );

  it('a demo whose slot binding is unknown is left alone', async () => {
    const { store, writes } = fakeStore([EXPIRED]);
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: async () => undefined,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('slot-unknown');
    expect(slots).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('a hostname already retired by an earlier sweep still lets the demo be recorded PURGED', async () => {
    const { store, writes } = fakeStore([{ demoId: 'd1', state: 'EXPIRING' }]);
    // Pre-retire the label the way an earlier sweep would have.
    await store.retireHostname('abc');
    writes.length = 0;
    const { broker } = fakeBroker('free');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(writes).toEqual(['retire:abc', 'PURGED:d1', 'unbind:d1']);
  });

  it('a failed sweep query does not ping the dead-man signal', async () => {
    const store: ReaperStore = {
      async expiredTerms() {
        throw new Error('database unreachable');
      },
      async transition() {},
      async hostname() {
        return null;
      },
      async retireHostname() {},
      async boundSlot() {
        return undefined;
      },
      async unbindSlot() {},
    };
    let pings = 0;
    await expect(
      sweepOnce({
        store,
        broker: fakeBroker('free').broker,
        slotOf: async () => SLOT,
        ping: async () => {
          pings += 1;
        },
        log: () => {},
      })
    ).rejects.toThrow('database unreachable');
    expect(pings).toBe(0);
  });
});

describe('the reaper reads the slot binding', () => {
  it('a demo with no binding is never reset: the store-backed slotOf answers undefined', async () => {
    const { store, writes, bindings } = fakeStore([EXPIRED], {}, new Map());
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: slotOfBinding(store),
      ping: async () => {},
      log: () => {},
    });
    expect(bindings.size).toBe(0);
    expect(report.outcomes.get('d1')).toBe('slot-unknown');
    expect(slots).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('a demo with a binding is reset on exactly the bound slot', async () => {
    const { store } = fakeStore([EXPIRED], {}, new Map([['d1', 4]]));
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      store,
      broker,
      slotOf: slotOfBinding(store),
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(slots).toEqual(['4']);
  });
});
