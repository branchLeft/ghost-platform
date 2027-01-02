import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoBroker } from '../../src/controlPlaneDemoBroker.js';
import type {
  Heartbeat,
  LifecycleDeps,
  LifecycleWorkerStore,
} from '../../src/controlPlaneDemoLifecycle.js';
import type { Arrival, StoredEvent } from '../../src/controlPlaneDemoProvision.js';
import { ESTATE, LEASE_MS, countingGate, virtualClock } from './demoProvisionRig.js';

/** A broker that answers every reconcile `running` on the slot sent, healthy at once, and remembers each slot. */
export interface SlotRecordingBroker extends DemoBroker {
  readonly reconciled: string[];
}

/**
 * How a slot's status answer is faked: healthy by default; `unhealthy` answers a running slot whose health check fails;
 * `error` answers phase error; `free` answers as the real broker does for an unbound slot (phase free, healthy false);
 * `unanswered` gives no reading; `throws` rejects.
 */
export type SickSlot = 'unhealthy' | 'error' | 'free' | 'unanswered' | 'throws';

export function slotRecordingBroker(
  sick: Readonly<Record<string, SickSlot>> = {}
): SlotRecordingBroker {
  const reconciled: string[] = [];
  return {
    reconciled,
    async reconcile(slot: SlotName) {
      reconciled.push(slot);
      return { kind: 'running', slot, colour: 'a' };
    },
    async status(slot: SlotName) {
      const mode = sick[slot];
      if (mode === 'throws') throw new Error('status unreachable');
      if (mode === 'unanswered') return undefined;
      if (mode === 'unhealthy') return { phase: 'running', healthy: false };
      if (mode === 'error') return { phase: 'error', healthy: false };
      if (mode === 'free') return { phase: 'free', healthy: false };
      return { phase: 'running', healthy: true };
    },
    async reset() {
      return 'free';
    },
    async freeze() {
      return { reply: 'detached', receipt: { entry: '0-1', sha256: '0'.repeat(64) } };
    },
    async demoDrain() {
      return 'drained';
    },
    async demoUndrain() {
      return 'released';
    },
  };
}

/** The reads and writes of a pass, in memory, for any number of demos. */
export interface MemoryWorkerStore extends LifecycleWorkerStore {
  /** Every call that matters to order, as `name` or `name:demo`. */
  readonly calls: string[];
  readonly states: Map<string, string>;
  /** The slot bindings: demo to slot. A demo is bound when the reconcile answered running. */
  readonly bindings: Map<string, number>;
  /** Slots held by something this pass did not make (a demo from an earlier pass). */
  preBound: number[];
  /** Demos whose request read throws this error, as a database fault or a missing record would. */
  readonly requestFails: Map<string, Error>;
  /** Makes the named read throw, as a database that went away would. */
  failOn: 'sweep' | 'claimed' | 'bound' | 'exclusive' | undefined;
  /** Holds a pass inside the sweep until released; undefined lets it through. */
  sweepGate: Promise<void> | undefined;
  /** How many passes are inside the guard at this moment, and the most there have been. */
  active: number;
  maxActive: number;
  /** What the sweep reports as moved to FAILED. */
  swept: string[];
  /** The threshold each sweep was asked for. */
  readonly sweepAsked: number[];
  /** Hostname labels retired by the pass, in the order they were retired. */
  readonly retired: string[];
  /** Demos whose extension the prospect asked for and no pass has granted yet, oldest first. */
  readonly extensionAsks: string[];
  /** The error each named grant throws, as a refused extension would. */
  readonly extensionRefusals: Map<string, Error>;
}

export function memoryWorkerStore(
  demoIds: readonly string[],
  clockMs: () => number
): MemoryWorkerStore {
  const states = new Map(demoIds.map((id) => [id, 'CLAIMED']));
  const bindings = new Map<string, number>();
  const labels = new Map<string, string>();
  const leases = new Map<string, Date>();
  const calls: string[] = [];
  const retired: string[] = [];
  let locked = false;
  const event = (id: string): StoredEvent => ({
    toState: states.get(id) ?? 'UNKNOWN',
    leaseEndsAt: leases.get(id) ?? null,
  });
  // A FAILED demo whose hostname is retired no longer holds its slot.
  const holds = (id: string): boolean => {
    const label = labels.get(id);
    return !(states.get(id) === 'FAILED' && label !== undefined && retired.includes(label));
  };
  const store: MemoryWorkerStore = {
    calls,
    states,
    bindings,
    retired,
    preBound: [],
    requestFails: new Map(),
    failOn: undefined,
    sweepGate: undefined,
    active: 0,
    maxActive: 0,
    swept: [],
    sweepAsked: [],
    async promoteWaiting(places) {
      calls.push('promote');
      const free = places - store.preBound.length - bindings.size;
      const moved = [...states]
        .filter(([, state]) => state === 'WAITING')
        .map(([id]) => id)
        .slice(0, Math.max(0, free));
      for (const id of moved) states.set(id, 'CLAIMED');
      return moved;
    },
    async unadmittedRequests() {
      return [...states]
        .filter(([, state]) => state === 'REQUESTED' || state === 'VERIFIED')
        .map(([demoId, state]) => ({ demoId, begun: state === 'VERIFIED' }));
    },
    async beginDemo(demoId: string) {
      states.set(demoId, 'VERIFIED');
    },
    async admit(demoId: string) {
      states.set(demoId, 'CLAIMED');
      return { state: 'CLAIMED' as const };
    },
    extensionAsks: [],
    extensionRefusals: new Map(),
    async extensionRequestsToGrant() {
      return [...store.extensionAsks];
    },
    async grantExtension(demoId: string) {
      calls.push(`grantExtension:${demoId}`);
      const refusal = store.extensionRefusals.get(demoId);
      if (refusal !== undefined) throw refusal;
      store.extensionAsks.splice(store.extensionAsks.indexOf(demoId), 1);
      return undefined;
    },
    async claimedDemoIds() {
      calls.push('claimed');
      if (store.failOn === 'claimed') throw new Error('claimed read failed');
      return [...states].filter(([, state]) => state === 'CLAIMED').map(([id]) => id);
    },
    async boundSlots() {
      calls.push('bound');
      if (store.failOn === 'bound') throw new Error('bound read failed');
      return [
        ...store.preBound,
        ...[...bindings].filter(([id]) => holds(id)).map(([, slot]) => slot),
      ];
    },
    async failedHoldings() {
      return [...states]
        .filter(([id, state]) => state === 'FAILED' && labels.has(id) && holds(id))
        .map(([demoId]) => ({ demoId, label: labels.get(demoId) as string }));
    },
    async boundSlot(demoId) {
      return bindings.get(demoId);
    },
    async demosBoundToSlot(slot) {
      return [...bindings].filter(([, bound]) => bound === slot).map(([id]) => id);
    },
    async sweepStaleProvisioning(seconds) {
      calls.push('sweep');
      store.sweepAsked.push(seconds);
      store.active += 1;
      store.maxActive = Math.max(store.maxActive, store.active);
      try {
        if (store.sweepGate !== undefined) await store.sweepGate;
        if (store.failOn === 'sweep') throw new Error('sweep failed');
        return store.swept;
      } finally {
        store.active -= 1;
      }
    },
    async exclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
      calls.push('exclusive');
      if (store.failOn === 'exclusive') throw new Error('guard failed');
      if (locked) return undefined;
      locked = true;
      try {
        return await work();
      } finally {
        locked = false;
      }
    },
    async currentState(demoId) {
      return states.has(demoId) ? event(demoId) : undefined;
    },
    async request(demoId) {
      const failure = store.requestFails.get(demoId);
      if (failure !== undefined) throw failure;
      return { verifiedAddress: `${demoId}@example.invalid` };
    },
    async hostname(demoId) {
      return labels.get(demoId) ?? null;
    },
    async allocateHostname(demoId) {
      const label = `label${labels.size + 1}`;
      labels.set(demoId, label);
      return label;
    },
    async transition(demoId, to) {
      calls.push(`${to}:${demoId}`);
      if (to === 'PROVISIONING') leases.set(demoId, new Date(clockMs() + LEASE_MS));
      states.set(demoId, to);
      return event(demoId);
    },
    async retireHostname(label) {
      retired.push(label);
    },
    async bindSlot(demoId, slot) {
      bindings.set(demoId, slot);
    },
  };
  return store;
}

export interface LifecycleRig {
  readonly store: MemoryWorkerStore;
  readonly broker: SlotRecordingBroker;
  readonly logs: string[];
  readonly heartbeats: Heartbeat[];
  readonly arrivals: Arrival[];
  readonly deps: LifecycleDeps;
}

export function lifecycleRig(
  demoIds: readonly string[],
  options: {
    slots?: readonly number[];
    staleProvisioningSeconds?: number;
    sick?: Readonly<Record<string, SickSlot>>;
  } = {}
): LifecycleRig {
  const clock = virtualClock();
  const store = memoryWorkerStore(demoIds, clock.nowMs);
  const broker = slotRecordingBroker(options.sick);
  const logs: string[] = [];
  const heartbeats: Heartbeat[] = [];
  const arrivals: Arrival[] = [];
  const deps: LifecycleDeps = {
    store,
    provision: {
      store,
      broker,
      estate: ESTATE,
      gate: countingGate(),
      sleep: clock.sleep,
      nowMs: clock.nowMs,
      pollIntervalMs: 1000,
      provisionTimeoutMs: 30_000,
      resendLimit: 2,
      sendArrival: async (arrival) => {
        arrivals.push(arrival);
      },
      log: (line) => logs.push(line),
    },
    slots: options.slots ?? [0, 1, 2, 3, 4, 5],
    staleProvisioningSeconds: options.staleProvisioningSeconds,
    nowMs: clock.nowMs,
    writeHeartbeat: async (heartbeat) => {
      heartbeats.push(heartbeat);
    },
    log: (line) => logs.push(line),
  };
  return { store, broker, logs, heartbeats, arrivals, deps };
}
