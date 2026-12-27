import { describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { ResetReply } from '../../src/controlPlaneDemoBroker.js';
import {
  slotOfBinding,
  sweepOnce,
  type ExpiredTerm,
  type ReaperStore,
} from '../../src/controlPlaneDemoReaper.js';

const SLOT_HOLDING = new Set(['LIVE', 'EXTENDED', 'EXPIRING']);

/**
 * A store that holds the given expired terms and records every write in order.
 * `due` is the set of demos whose term has passed by the database's clock; a
 * test moves a demo out of it to model an extension that landed in between.
 */
function fakeStore(
  terms: ExpiredTerm[],
  hostnames: Record<string, string | null> = {},
  ended: string[] = [],
  bindings: Map<string, number> = new Map(terms.map((t) => [t.demoId, 2])),
  stopHeld = false
) {
  const writes: string[] = [];
  const counts = { stopAttempts: 0 };
  const asked = new Set(ended);
  const retired = new Set<string>();
  const state = new Map(terms.map((t) => [t.demoId, t.state]));
  const due = new Set(terms.map((t) => t.demoId));
  let sweeping = false;
  const store: ReaperStore = {
    async endRequested() {
      return [...asked].filter((id) => ['LIVE', 'EXTENDED'].includes(state.get(id) ?? ''));
    },
    async endAtRequest(demoId) {
      if (!asked.has(demoId))
        throw Object.assign(new Error('no request'), { name: 'EndRefusedError' });
      writes.push(`END:${demoId}`);
      state.set(demoId, 'EXPIRING');
      due.add(demoId);
    },
    async expiredTerms() {
      return terms
        .filter((t) => due.has(t.demoId) && SLOT_HOLDING.has(state.get(t.demoId) ?? ''))
        .map((t) => ({ demoId: t.demoId, state: state.get(t.demoId) ?? t.state }));
    },
    async expireIfDue(demoId) {
      const now = state.get(demoId) ?? '';
      if (!due.has(demoId) || !SLOT_HOLDING.has(now)) return false;
      if (now !== 'EXPIRING') {
        writes.push(`EXPIRING:${demoId}`);
        state.set(demoId, 'EXPIRING');
      }
      return true;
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
    async promoteWaiting() {
      return [];
    },
    async unbindSlot(demoId) {
      writes.push(`unbind:${demoId}`);
      bindings.delete(demoId);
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
    async exclusiveStop(work) {
      counts.stopAttempts += 1;
      return stopHeld ? undefined : work();
    },
  };
  return { store, writes, state, due, bindings, counts };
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
      places: 6,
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

  it('a demo the prospect asked to end is ended, reset and recorded PURGED in the same sweep', async () => {
    // Its term is in the future: not offered as expired until the end moves it.
    const inTerm: ExpiredTerm = { demoId: 'd9', state: 'LIVE' };
    const { store, writes, due } = fakeStore([inTerm], {}, ['d9']);
    due.delete('d9');
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d9')).toBe('purged');
    expect(slots).toEqual([SLOT]);
    expect(writes).toEqual(['END:d9', 'retire:abc', 'PURGED:d9', 'unbind:d9']);
  });

  it('a demo nobody asked to end, still in term, is left alone: no end, no reset', async () => {
    const inTerm: ExpiredTerm = { demoId: 'd8', state: 'LIVE' };
    const { store, writes, due } = fakeStore([inTerm]);
    due.delete('d8');
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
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

  it('an end the store refuses is logged and does not stop the others or the sweep', async () => {
    const { store, writes } = fakeStore([EXPIRED], {}, ['d1', 'ghost']);
    const { broker } = fakeBroker('free');
    const logs: string[] = [];
    const ended = store.endAtRequest;
    store.endAtRequest = async (demoId) => {
      if (demoId === 'd1') throw Object.assign(new Error('nope'), { name: 'EndRefusedError' });
      return ended.call(store, demoId);
    };
    store.endRequested = async () => ['d1', 'ghost'];
    const report = await sweepOnce({
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: (line) => logs.push(line),
    });
    expect(logs.some((line) => line.includes('d1') && line.includes('EndRefusedError'))).toBe(true);
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(writes).toContain('PURGED:d1');
  });

  it('a lease in term is untouched: it is not offered to the reaper, so nothing is written', async () => {
    const { store, writes } = fakeStore([]);
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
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
      places: 6,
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
        places: 6,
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
      places: 6,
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
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(writes).toEqual(['retire:abc', 'PURGED:d1', 'unbind:d1']);
  });

  it.each(['EXTENDED', 'PROMOTING'] as const)(
    'a demo moved to %s between the list and the move is not reset (stale read)',
    async (to) => {
      const { store, writes, state, due } = fakeStore([EXPIRED]);
      const { slots, broker } = fakeBroker('free');
      const listed = store.expiredTerms;
      store.expiredTerms = async () => {
        const found = await listed.call(store);
        // The extension (or promotion) lands after the list was read.
        state.set('d1', to);
        if (to === 'EXTENDED') due.delete('d1');
        return found;
      };
      const report = await sweepOnce({
        places: 6,
        store,
        broker,
        slotOf: async () => SLOT,
        ping: async () => {},
        log: () => {},
      });
      expect(report.outcomes.get('d1')).toBe('no-longer-due');
      expect(slots).toEqual([]);
      expect(writes).toEqual([]);
      expect(state.get('d1')).toBe(to);
    }
  );

  it('two concurrent sweeps send exactly one reset', async () => {
    const { store, writes } = fakeStore([EXPIRED]);
    const { slots, broker } = fakeBroker('free');
    let pings = 0;
    const deps = {
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {
        pings += 1;
      },
      log: () => {},
    };
    const [first, second] = await Promise.all([sweepOnce(deps), sweepOnce(deps)]);
    expect(slots).toEqual([SLOT]);
    expect(writes.filter((w) => w.startsWith('PURGED'))).toEqual(['PURGED:d1']);
    expect([first.skipped, second.skipped].sort()).toEqual([false, true]);
    expect(pings).toBe(1);
  });

  it('a failed sweep query does not ping the dead-man signal', async () => {
    const store: ReaperStore = {
      async endRequested() {
        return [];
      },
      async endAtRequest() {},
      async expiredTerms() {
        throw new Error('database unreachable');
      },
      async expireIfDue() {
        return false;
      },
      async transition() {},
      async hostname() {
        return null;
      },
      async retireHostname() {},
      async boundSlot() {
        return undefined;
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
    };
    let pings = 0;
    await expect(
      sweepOnce({
        places: 6,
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
    const { store, writes, bindings } = fakeStore([EXPIRED], {}, [], new Map());
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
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
    const { store } = fakeStore([EXPIRED], {}, [], new Map([['d1', 4]]));
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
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

describe('the reaper and the stop lock', () => {
  it('a sweep that finds the stop lock held resets nothing, writes nothing and does not ping', async () => {
    const { store, writes, counts } = fakeStore([EXPIRED], {}, [], new Map([['d1', 2]]), true);
    const { slots, broker } = fakeBroker('free');
    let pings = 0;
    const report = await sweepOnce({
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {
        pings += 1;
      },
      log: () => {},
    });
    expect(counts.stopAttempts).toBe(1);
    expect(report.skipped).toBe(true);
    expect(report.outcomes.size).toBe(0);
    expect(slots).toEqual([]);
    expect(writes).toEqual([]);
    expect(pings).toBe(0);
  });

  it('a sweep that finds the build lock held never tries the stop lock', async () => {
    const { store, writes, counts } = fakeStore([EXPIRED], {}, [], new Map([['d1', 2]]));
    const buildHeld: ReaperStore = {
      ...store,
      async exclusive() {
        return undefined;
      },
    };
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
      store: buildHeld,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.skipped).toBe(true);
    expect(counts.stopAttempts).toBe(0);
    expect(slots).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('with both locks free, the sweep takes the stop lock once and purges the expired term', async () => {
    const { store, counts } = fakeStore([EXPIRED], {}, [], new Map([['d1', 2]]));
    const { slots, broker } = fakeBroker('free');
    const report = await sweepOnce({
      places: 6,
      store,
      broker,
      slotOf: async () => SLOT,
      ping: async () => {},
      log: () => {},
    });
    expect(report.skipped).toBe(false);
    expect(counts.stopAttempts).toBe(1);
    expect(report.outcomes.get('d1')).toBe('purged');
    expect(slots).toEqual([SLOT]);
  });
});
