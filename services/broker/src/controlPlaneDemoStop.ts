/**
 * The control-plane demo stop worker: carries out each stop the owner has put on
 * record. For each one it resets the demo's slot, retires its address, and only
 * then records KILLED, which gives the place back. The order matters: a slot
 * that does not answer `free` stays held, so the demo keeps its place and the
 * next run retries. The stop pass holds the stop lock (the store's `exclusive`,
 * which the portal binds to that lock). The expiry reaper's sweep takes the same
 * stop lock inside the build lock, so a purge never races a stop; a stop pass
 * never takes the build lock, so a stop does not wait for a build.
 */
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoBroker } from './controlPlaneDemoBroker.js';

/**
 * The part of the lifecycle store the stop worker uses. The store, not this
 * worker, decides what is allowed: `markKilled` refuses unless the demo holds a
 * slot, and `stopRequested` lists only demos whose stop is on record and not yet
 * KILLED.
 */
export interface StopStore {
  stopRequested(): Promise<readonly string[]>;
  /**
   * Atomic recheck, in one transaction with the row locked: true only while the
   * demo's latest state is LIVE or EXTENDED and its binding still names `slot`.
   * The worker resets a slot only after this answers true. A stale stop (a
   * promoted trial, a slot since reused, a demo already KILLED) answers false
   * and nothing is reset.
   */
  claimStop(demoId: string, slot: SlotName): Promise<boolean>;
  /** Moves a slot-holding demo to KILLED. Refuses any other state. */
  markKilled(demoId: string): Promise<unknown>;
  hostname(demoId: string): Promise<string | null>;
  retireHostname(label: string): Promise<void>;
  /** Runs `work` while no other stop pass or reaper sweep holds the stop lock; undefined, without running it, when one does. */
  exclusive<T>(work: () => Promise<T>): Promise<T | undefined>;
  boundSlot(demoId: string): Promise<number | undefined>;
}

export interface StopDeps {
  readonly store: StopStore;
  readonly broker: Pick<DemoBroker, 'reset'>;
  readonly slotOf: (demoId: string) => Promise<SlotName | undefined>;
  /** Reason codes only: never a hostname, address or response body. */
  readonly log: (line: string) => void;
}

export type StopOutcome = 'killed' | 'held' | 'slot-unknown' | 'stale' | 'failed';

export interface StopReport {
  readonly outcomes: ReadonlyMap<string, StopOutcome>;
  /** True when another sweep was running, so this one carried out nothing. */
  readonly skipped: boolean;
}

/** Carries out one stop. Never throws: a failure is an outcome, so one stop cannot block the others. */
async function stopOne(deps: StopDeps, demoId: string): Promise<StopOutcome> {
  const { store, broker, log } = deps;
  const slot = await deps.slotOf(demoId);
  if (slot === undefined) {
    log(`stop demo ${demoId}: slot binding unknown, left for the next run`);
    return 'slot-unknown';
  }
  try {
    if (!(await store.claimStop(demoId, slot))) {
      log(
        `stop demo ${demoId} slot ${slot}: no longer a running trial on this slot, nothing reset`
      );
      return 'stale';
    }
    const reply = await broker.reset(slot);
    if (reply !== 'free') {
      log(`stop demo ${demoId} slot ${slot}: reset answered ${reply}, retried next run`);
      return 'held';
    }
    const label = await store.hostname(demoId);
    if (label !== null) {
      try {
        await store.retireHostname(label);
      } catch (error) {
        // Retired by an earlier run whose KILLED did not land: the retirement is the end state.
        if ((error as Error).name !== 'HostnameRetiredError') throw error;
      }
    }
    await store.markKilled(demoId);
    log(`stop demo ${demoId} slot ${slot}: killed`);
    return 'killed';
  } catch (error) {
    log(`stop demo ${demoId} slot ${slot}: failed (${(error as Error).name})`);
    return 'failed';
  }
}

/** One pass over every stop on record. Holds the store guard for its whole run. */
export async function stopSweepOnce(deps: StopDeps): Promise<StopReport> {
  const report = await deps.store.exclusive(async () => {
    const outcomes = new Map<string, StopOutcome>();
    for (const demoId of await deps.store.stopRequested()) {
      outcomes.set(demoId, await stopOne(deps, demoId));
    }
    return outcomes;
  });
  return report === undefined
    ? { outcomes: new Map(), skipped: true }
    : { outcomes: report, skipped: false };
}
