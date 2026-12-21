import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// The rule for mail still queued on a demo before its slot is reset. Reset
// destroys the queue, so the queue is taken first, and the slot is reset only
// after a poll answers empty. A queue that is still not empty after the polls of
// one pass is held, and nothing is reset. The hold is reported as overdue once
// it has lasted a day. Reason codes only.

/** How long a queue may stay unsent before the hold is reported as overdue. */
export const MAIL_HOLD_MS = 24 * 60 * 60 * 1000;
/** Polls in one pass. A queue still not empty after these is held for the next pass. */
export const MAIL_POLLS_PER_PASS = 50;

export interface QueueTake {
  /** Items taken and kept, durably, before this answer. */
  readonly kept: number;
  /** True when the poll answered that nothing else is queued. */
  readonly empty: boolean;
}

/**
 * The demo's mail queue on the slot. `takeAndKeep` must keep what it takes
 * before it answers, so a reset after an empty answer loses nothing.
 */
export interface MailQueue {
  takeAndKeep(slot: number): Promise<QueueTake>;
}

/** When each demo's queue was first held, so the day is counted across passes. */
export interface HoldLedger {
  heldSince(demoId: string): Promise<number | undefined>;
  setHeldSince(demoId: string, atMs: number): Promise<void>;
  clear(demoId: string): Promise<void>;
}

export type QueueOutcome =
  | { readonly kind: 'empty'; readonly kept: number }
  | { readonly kind: 'unsent'; readonly kept: number; readonly overdue: boolean };

/** Polls until an empty answer, or the pass's limit. Never resets anything. */
export async function drainQueueBeforeReset(args: {
  readonly queue: MailQueue;
  readonly ledger: HoldLedger;
  readonly demoId: string;
  readonly slot: number;
  readonly nowMs: () => number;
}): Promise<QueueOutcome> {
  let kept = 0;
  for (let poll = 0; poll < MAIL_POLLS_PER_PASS; poll += 1) {
    const take = await args.queue.takeAndKeep(args.slot);
    kept += take.kept;
    if (take.empty) {
      await args.ledger.clear(args.demoId);
      return { kind: 'empty', kept };
    }
  }
  const now = args.nowMs();
  let since = await args.ledger.heldSince(args.demoId);
  if (since === undefined) {
    since = now;
    await args.ledger.setHeldSince(args.demoId, since);
  }
  return { kind: 'unsent', kept, overdue: now - since >= MAIL_HOLD_MS };
}

/** A hold ledger kept in one JSON file, written whole and renamed into place. */
export function fileHoldLedger(path: string): HoldLedger {
  const read = (): Record<string, number> => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>;
    } catch {
      return {};
    }
  };
  const write = (value: Record<string, number>): void => {
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
  };
  return {
    async heldSince(demoId) {
      return read()[demoId];
    },
    async setHeldSince(demoId, atMs) {
      write({ ...read(), [demoId]: atMs });
    },
    async clear(demoId) {
      const all = read();
      if (!(demoId in all)) return;
      delete all[demoId];
      write(all);
    },
  };
}
