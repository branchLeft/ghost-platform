import type { DemoBroker } from 'ghost-platform-broker/demo-broker';
import { stopSweepOnce, type StopOutcome, type StopStore } from 'ghost-platform-broker/demo-stop';
import type { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';

// One pass of the owner's stop requests: each recorded stop on a running trial is
// carried out by the broker's stop worker. The pass takes the stop lock, not the
// build lock, so a stop never waits behind a build that is provisioning a trial.
// Each line the worker logs is passed on as a `stop_detail` event with its demo id
// and slot removed, so the reason (a reset reply, an error's class name) reaches the
// log. A line of any other shape is replaced by a fixed code. Never a demo id, slot,
// hostname, address or response body.

/** The slot names the broker takes: the same type the broker's own reset takes. */
type SlotName = Parameters<DemoBroker['reset']>[0];

/** The provisioner calls a stop pass makes. `ProvisionerDb` satisfies this; a test may pass a copy of it. */
export type StopDb = Pick<
  ProvisionerDb,
  | 'stopRequested'
  | 'claimStop'
  | 'markKilled'
  | 'hostname'
  | 'retireHostname'
  | 'exclusiveStop'
  | 'boundSlot'
>;

export interface StopPassDeps {
  readonly db: StopDb;
  readonly broker: Pick<DemoBroker, 'reset'>;
  /** One line of JSON per event; the caller writes it to stderr. */
  readonly writeLine: (line: string) => void;
}

/** How many demos ended in each outcome this pass; `skipped` when another stop pass held the lock. */
export interface StopPassSummary {
  readonly skipped: boolean;
  readonly outcomes: Readonly<Record<StopOutcome, number>>;
}

const OUTCOMES: readonly StopOutcome[] = ['killed', 'held', 'slot-unknown', 'stale', 'failed'];

/** The worker's line: `stop demo <id>: <detail>`, or with `slot <n>` before the colon. Only the detail is kept. */
const WORKER_LINE = /^stop demo \S+?(?: slot \d+)?: (.+)$/;

/** What a worker line that does not have the expected shape is logged as. */
export const UNRECOGNISED_DETAIL = 'unrecognised_detail';

/** One `stop_detail` line for one worker line: the detail with its demo id and slot removed. */
export function stopDetailLine(workerLine: string): string {
  const detail = WORKER_LINE.exec(workerLine)?.[1] ?? UNRECOGNISED_DETAIL;
  return JSON.stringify({ event: 'stop_detail', detail });
}

/** Makes the stop store the worker uses from the provisioner, with the stop lock as its guard. */
export function stopStoreOf(db: StopDb): StopStore {
  return {
    stopRequested: () => db.stopRequested(),
    claimStop: (demoId, slot) => db.claimStop(demoId, slot),
    markKilled: async (demoId) => {
      await db.markKilled(demoId);
    },
    hostname: (demoId) => db.hostname(demoId),
    retireHostname: (label) => db.retireHostname(label),
    exclusive: (work) => db.exclusiveStop(work),
    boundSlot: (demoId) => db.boundSlot(demoId),
  };
}

/** Runs one stop pass. Throws only when the pass itself cannot read or guard the database. */
export async function runStopPass(deps: StopPassDeps): Promise<StopPassSummary> {
  const { db, broker, writeLine } = deps;
  const report = await stopSweepOnce({
    store: stopStoreOf(db),
    broker,
    slotOf: async (demoId): Promise<SlotName | undefined> => {
      const slot = await db.boundSlot(demoId);
      return slot === undefined ? undefined : (String(slot) as SlotName);
    },
    log: (line) => writeLine(stopDetailLine(line)),
  });

  const outcomes = Object.fromEntries(OUTCOMES.map((code) => [code, 0])) as Record<
    StopOutcome,
    number
  >;
  if (report.skipped) {
    writeLine(
      JSON.stringify({ event: 'stop_pass_skipped', reason: 'another_stop_pass_holds_lock' })
    );
    return { skipped: true, outcomes };
  }
  for (const outcome of report.outcomes.values()) outcomes[outcome] += 1;
  for (const outcome of OUTCOMES) {
    if (outcomes[outcome] > 0) {
      writeLine(JSON.stringify({ event: 'stop_outcome', outcome, count: outcomes[outcome] }));
    }
  }
  return { skipped: false, outcomes };
}
