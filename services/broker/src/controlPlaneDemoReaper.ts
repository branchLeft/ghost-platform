/**
 * The control-plane demo reaper (LLD-12 section 03, the lease's end; design in
 * ghost-platform-docs 19-try-it-now-design/12a). One sweep finds every demo
 * whose term has passed while it still holds a slot, and for each one, in
 * order:
 *
 * 1. moves a LIVE or EXTENDED demo to EXPIRING (the state machine allows it);
 * 2. sends the broker's ordinary signed `/reset` for the demo's slot;
 * 3. only when the reset answers `free`, retires the demo's hostname in the
 *    register and records PURGED.
 *
 * Any other reset answer (`refused`, `locked`, `unanswered`) leaves the
 * hostname unretired and the demo unrecorded: the next sweep asks again. The
 * reaper holds no key of its own; it is handed the control plane's `DemoBroker`
 * (the same signed tunnel the lifecycle worker uses), so it cannot reach the
 * broker any other way. The database is reached only through `ReaperStore`,
 * which the portal data layer's `ProvisionerDb` satisfies structurally, so this
 * package does not depend on the portal.
 *
 * A sweep that completes (its query answered) calls `ping` once, the dead-man
 * signal. A sweep that throws before that does not ping, so the dead-man
 * silence is what reports a stopped reaper. The ping is never on a timer of
 * its own (the drain workers' rule, deadmans-switch/src/heartbeat.ts).
 */
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoBroker } from './controlPlaneDemoBroker.js';

/** A demo whose term has passed while it still holds a slot. */
export interface ExpiredTerm {
  readonly demoId: string;
  /** The state the demo is in now: LIVE, EXTENDED or EXPIRING. */
  readonly state: string;
}

/**
 * The part of the lifecycle store the reaper uses. `ProvisionerDb` (the
 * insert-only `portal_provisioner` role) has these methods with these shapes.
 * `expiredTerms` answers by the database's clock; the reaper never passes a time.
 */
export interface ReaperStore {
  expiredTerms(): Promise<readonly ExpiredTerm[]>;
  transition(demoId: string, to: 'EXPIRING' | 'PURGED'): Promise<unknown>;
  hostname(demoId: string): Promise<string | null>;
  retireHostname(label: string): Promise<void>;
  /** The slot a demo's binding names; undefined when none was recorded. */
  boundSlot(demoId: string): Promise<number | undefined>;
  /** Deletes a demo's binding. The database allows it only once the demo is PURGED. */
  unbindSlot(demoId: string): Promise<void>;
}

/**
 * The production `slotOf`: the slot the demo's binding names. A demo with no
 * binding answers undefined, and the reaper then sends no reset for it.
 */
export function slotOfBinding(
  store: Pick<ReaperStore, 'boundSlot'>
): (demoId: string) => Promise<SlotName | undefined> {
  return async (demoId) => {
    const slot = await store.boundSlot(demoId);
    return slot === undefined ? undefined : (String(slot) as SlotName);
  };
}

export interface ReaperDeps {
  readonly store: ReaperStore;
  readonly broker: Pick<DemoBroker, 'reset'>;
  /** The slot a demo holds. Undefined when the binding is not known: the demo is then left alone. */
  readonly slotOf: (demoId: string) => Promise<SlotName | undefined>;
  /** The dead-man signal. Called once, after a sweep whose query answered. */
  readonly ping: () => Promise<void>;
  /** Reason codes only: never a hostname, address or response body. */
  readonly log: (line: string) => void;
}

export type ReapOutcome = 'purged' | 'held' | 'slot-unknown' | 'failed';

export interface SweepReport {
  readonly outcomes: ReadonlyMap<string, ReapOutcome>;
}

/**
 * Reaps one demo. Never throws: a failure is an outcome, so one demo cannot
 * stop the sweep for the others.
 */
async function reapOne(deps: ReaperDeps, term: ExpiredTerm): Promise<ReapOutcome> {
  const { store, broker, log } = deps;
  const slot = await deps.slotOf(term.demoId);
  if (slot === undefined) {
    log(`reap demo ${term.demoId}: slot binding unknown, left alone`);
    return 'slot-unknown';
  }
  try {
    if (term.state !== 'EXPIRING') await store.transition(term.demoId, 'EXPIRING');
    const reply = await broker.reset(slot);
    if (reply !== 'free') {
      log(
        `reap demo ${term.demoId} slot ${slot}: reset answered ${reply}, held for the next sweep`
      );
      return 'held';
    }
    const label = await store.hostname(term.demoId);
    if (label !== null) {
      try {
        await store.retireHostname(label);
      } catch (error) {
        // Already retired by an earlier sweep whose PURGED did not land: the
        // retirement is the end state, so carry on to record it.
        if ((error as Error).name !== 'HostnameRetiredError') throw error;
      }
    }
    await store.transition(term.demoId, 'PURGED');
    await store.unbindSlot(term.demoId);
    log(`reap demo ${term.demoId} slot ${slot}: purged`);
    return 'purged';
  } catch (error) {
    log(`reap demo ${term.demoId} slot ${slot}: failed (${(error as Error).name})`);
    return 'failed';
  }
}

/**
 * One sweep over every expired term. Throws only when the query itself fails,
 * and then does not ping.
 */
export async function sweepOnce(deps: ReaperDeps): Promise<SweepReport> {
  const terms = await deps.store.expiredTerms();
  const outcomes = new Map<string, ReapOutcome>();
  for (const term of terms) {
    outcomes.set(term.demoId, await reapOne(deps, term));
  }
  await deps.ping();
  return { outcomes };
}
