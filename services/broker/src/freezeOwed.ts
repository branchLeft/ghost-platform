/**
 * The lasting record that a slot's freeze is owed. A freeze is owed from the
 * first try of a freeze until a confirmed detach (or the existing already-free
 * rule) clears it. While the record stands, no reset route may wipe the slot,
 * whatever the slot's own state says.
 *
 * The record is a file of its own beside the slot's state file, not a field in
 * it. The state file is written under the slot lock; the record is written
 * before a freeze takes the lock, so a try that is refused as `locked` still
 * leaves the freeze owed. Writes go by temp file, fsync and rename
 * (`writeFileAtomic`), so a restart reads either the whole record or none.
 *
 * Fail closed: a record that exists but is unreadable or malformed still counts
 * as owed. Only a missing file means nothing is owed. Nothing clears it by time.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { removeFileIfPresent, writeFileAtomic } from './atomicFile.js';

/** Pause between freeze tries while a freeze is owed. Fixed, so the schedule is one number. */
export const FREEZE_OWED_RETRY_MS = 60_000;

/** Age at which a freeze still owed is logged as overdue by the retrier. `GET /status` does not carry it. */
export const FREEZE_OWED_OVERDUE_MS = 15 * 60_000;

/** What the record reads as: nothing owed, owed and young, or owed past the overdue age. Internal; not on `GET /status`. */
export type FreezeOwedStatus = 'absent' | 'pending' | 'overdue';

export interface FreezeOwedReading {
  /** True when the record stands. An unreadable record reads as present. */
  readonly present: boolean;
  /** Milliseconds since the record was first written. Infinity when it cannot be read. */
  readonly ageMs: number;
}

function recordPath(dir: string, slot: SlotName): string {
  return join(dir, `${slot}.freeze-owed`);
}

export async function readFreezeOwed(
  dir: string,
  slot: SlotName,
  nowMs: number
): Promise<FreezeOwedReading> {
  try {
    const info = await stat(recordPath(dir, slot));
    return { present: true, ageMs: nowMs - info.mtimeMs };
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return { present: false, ageMs: 0 };
    // Cannot tell whether it stands: fail closed, and read as overdue.
    return { present: true, ageMs: Number.POSITIVE_INFINITY };
  }
}

export function freezeOwedStatusOf(reading: FreezeOwedReading): FreezeOwedStatus {
  if (!reading.present) return 'absent';
  return reading.ageMs >= FREEZE_OWED_OVERDUE_MS ? 'overdue' : 'pending';
}

/**
 * Writes the record if none stands. Never rewrites an existing one, so its
 * modification time stays the moment the freeze was first owed.
 */
export async function markFreezeOwed(dir: string, slot: SlotName): Promise<void> {
  const reading = await readFreezeOwed(dir, slot, Date.now());
  if (reading.present) return;
  await writeFileAtomic(recordPath(dir, slot), '{"owed":true}\n');
}

/** Removes the record. Called only after a confirmed detach, or by the already-free rule. */
export async function clearFreezeOwed(dir: string, slot: SlotName): Promise<void> {
  await removeFileIfPresent(recordPath(dir, slot));
}

export interface FreezeOwedRetrier {
  /** One pass: every slot still owed gets one freeze try. Resolves when the pass is done. */
  tick(): Promise<void>;
  stop(): void;
}

/**
 * Retries every owed freeze on a fixed pause until its record is cleared. The
 * try itself is `attempt`, which takes the slot lock and reports nothing: a
 * busy slot is skipped and tried on the next pass.
 */
export function startFreezeOwedRetrier(options: {
  readonly dir: string;
  readonly slots: readonly SlotName[];
  readonly intervalMs: number;
  readonly attempt: (slot: SlotName) => Promise<void>;
  readonly log: (line: string) => void;
}): FreezeOwedRetrier {
  let running = false;
  async function tick(): Promise<void> {
    // One pass at a time: a slow try must not stack a second pass behind it.
    if (running) return;
    running = true;
    try {
      for (const slot of options.slots) {
        const reading = await readFreezeOwed(options.dir, slot, Date.now());
        if (!reading.present) continue;
        try {
          await options.attempt(slot);
        } catch (err) {
          options.log(`freeze owed for slot "${slot}" retry failed: ${(err as Error).message}`);
        }
        // Still owed after a try: report it overdue once it is old enough. The line names no file and no hash.
        const after = await readFreezeOwed(options.dir, slot, Date.now());
        if (after.present && freezeOwedStatusOf(after) === 'overdue') {
          options.log(`freeze owed overdue for slot "${slot}"`);
        }
      }
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => {
    tick().catch(() => {
      options.log('freeze owed retry pass failed; the record stands');
    });
  }, options.intervalMs);
  timer.unref();
  return {
    tick,
    stop: () => clearInterval(timer),
  };
}
