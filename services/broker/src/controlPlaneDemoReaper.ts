/**
 * The control-plane demo reaper: one sweep expires every demo whose term has
 * passed and resets its slot. Sweep order, failure rules and the dead-man
 * ping are in controlPlaneDemoReaper.md, beside this file.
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
  /**
   * The demos a prospect has asked to end that still hold a slot they can give
   * up early (LIVE or EXTENDED). Answered by the database's own record of the
   * prospect's request; the reaper never ends a demo that is not on this list.
   */
  endRequested(): Promise<readonly string[]>;
  /**
   * Ends one such demo at the prospect's request: the store refuses unless the
   * request is on record, and moves the term's end to now, which makes the
   * demo an expired term for this same sweep.
   */
  endAtRequest(demoId: string): Promise<unknown>;
  expiredTerms(): Promise<readonly ExpiredTerm[]>;
  /**
   * Moves the demo to EXPIRING if, re-checked in the same transaction as the
   * write, it still holds a slot and its term has passed. Resolves false, and
   * writes nothing, when it no longer does.
   */
  expireIfDue(demoId: string): Promise<boolean>;
  /**
   * Gives each free place (at most `places`) to the longest-waiting request,
   * so a place cleared by a purge is filled at once. Returns the ids moved.
   */
  promoteWaiting(places: number): Promise<readonly string[]>;
  transition(demoId: string, to: 'PURGED'): Promise<unknown>;
  hostname(demoId: string): Promise<string | null>;
  retireHostname(label: string): Promise<void>;
  /**
   * Runs `work` while no other sweep does. Resolves undefined, without running
   * `work`, when another sweep holds the guard.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T | undefined>;
  /**
   * Runs `work` while no stop pass does. The sweep takes it inside `exclusive`,
   * so a purge never frees a slot that a stop pass is about to reset. Resolves
   * undefined, without running `work`, when a stop pass holds it.
   */
  exclusiveStop<T>(work: () => Promise<T>): Promise<T | undefined>;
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
  /** The places the lifecycle offers (the same count the lifecycle worker is given). */
  readonly places: number;
  /** The slot a demo holds. Undefined when the binding is not known: the demo is then left alone. */
  readonly slotOf: (demoId: string) => Promise<SlotName | undefined>;
  /** The dead-man signal. Called once, after a sweep whose query answered. */
  readonly ping: () => Promise<void>;
  /** Reason codes only: never a hostname, address or response body. */
  readonly log: (line: string) => void;
}

export type ReapOutcome = 'purged' | 'held' | 'slot-unknown' | 'no-longer-due' | 'failed';

export interface SweepReport {
  readonly outcomes: ReadonlyMap<string, ReapOutcome>;
  /** True when another sweep was running, so this one sent nothing and did not ping. */
  readonly skipped: boolean;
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
    if (!(await store.expireIfDue(term.demoId))) {
      log(`reap demo ${term.demoId}: no longer past its term, left alone`);
      return 'no-longer-due';
    }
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
    await store.promoteWaiting(deps.places);
    return 'purged';
  } catch (error) {
    log(`reap demo ${term.demoId} slot ${slot}: failed (${(error as Error).name})`);
    return 'failed';
  }
}

/**
 * Ends every demo a prospect asked to end, so the expiry step below finds it
 * with its term passed. A demo that cannot be ended now (it moved on, or the
 * store refused) is logged and left for the next sweep; one demo never stops
 * the others. Reason codes only.
 */
async function endRequestedDemos(deps: ReaperDeps): Promise<void> {
  for (const demoId of await deps.store.endRequested()) {
    try {
      await deps.store.endAtRequest(demoId);
      deps.log(`reap demo ${demoId}: ended at the prospect's request`);
    } catch (error) {
      deps.log(`reap demo ${demoId}: end request not applied (${(error as Error).name})`);
    }
  }
}

/** One sweep's body, run only while it holds the store's guard. */
async function runSweep(deps: ReaperDeps): Promise<SweepReport> {
  await endRequestedDemos(deps);
  const terms = await deps.store.expiredTerms();
  const outcomes = new Map<string, ReapOutcome>();
  for (const term of terms) {
    outcomes.set(term.demoId, await reapOne(deps, term));
  }
  await deps.ping();
  return { outcomes, skipped: false };
}

/**
 * One sweep over every expired term. At most one sweep runs at a time, and it
 * runs only while no stop pass does: the sweep takes the build lock, then the
 * stop lock inside it. If either is held elsewhere, the sweep answers `skipped`
 * and sends nothing. Throws only when the query itself fails, and then does not ping.
 */
export async function sweepOnce(deps: ReaperDeps): Promise<SweepReport> {
  const report = await deps.store.exclusive(() => deps.store.exclusiveStop(() => runSweep(deps)));
  return report ?? { outcomes: new Map(), skipped: true };
}
