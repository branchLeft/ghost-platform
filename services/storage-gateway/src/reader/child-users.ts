/**
 * Clearing a child user between files. Each place of the reader has a user of its own (config.ts,
 * CHILD_UIDS_ENV). After every file, whatever happened to its child, every process that still runs as that
 * user is found and killed before the user is used again. A user that cannot be cleared is retired: the pool
 * never gives it another file, and the file that found it is refused (fingerprint-pool.ts).
 *
 * Processes are read from /proc (`Uid:` in each `status`, the real user). Where there is no /proc, listing
 * throws and the user cannot be cleared: that is why the isolated mode is refused anywhere but Linux as user 0.
 */
import { readdirSync, readFileSync } from 'node:fs';

export const DEFAULT_PROC = '/proc';
const KILL_ROUNDS = 5;
const ROUND_WAIT_MS = 20;

export interface ClearDeps {
  /** The process numbers that run as the user. Throws when they cannot be read. */
  readonly list: (uid: number) => readonly number[];
  /** Ends one process. A process that already ended is no failure. */
  readonly kill: (pid: number) => void;
  /** Waits between rounds. */
  readonly wait: (ms: number) => Promise<void>;
}

/** The process numbers under `procRoot` whose real user is `uid`. A process that ends while it is read is skipped. */
export function listUidProcesses(uid: number, procRoot: string = DEFAULT_PROC): number[] {
  const found: number[] = [];
  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    let status: string;
    try {
      status = readFileSync(`${procRoot}/${entry}/status`, 'utf8');
    } catch {
      continue; // ended while it was read
    }
    const real = /^Uid:\s+(\d+)/m.exec(status);
    if (real !== null && Number(real[1]) === uid) found.push(Number(entry));
  }
  return found;
}

/** The default deps: /proc for the listing, SIGKILL for each process, a timer for the wait. */
export function procClearDeps(procRoot: string = DEFAULT_PROC): ClearDeps {
  return {
    list: (uid) => listUidProcesses(uid, procRoot),
    kill: (pid) => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * True when no process runs as `uid` after the kills. Each round lists the user's processes, kills them, and
 * waits; a listing that throws is a user that cannot be cleared (false).
 */
export async function clearUid(uid: number, deps: ClearDeps): Promise<boolean> {
  try {
    for (let round = 0; round < KILL_ROUNDS; round += 1) {
      const pids = deps.list(uid);
      if (pids.length === 0) return true;
      for (const pid of pids) deps.kill(pid);
      await deps.wait(ROUND_WAIT_MS);
    }
    return deps.list(uid).length === 0;
  } catch {
    return false;
  }
}
