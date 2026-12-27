import type { MailClass } from './sendingTarget.js';
import { DEFAULT_PIN_TTL_MS } from './sweegoUsage.js';

/**
 * The queue of a Sweego customer's mail that is waiting. A message that Sweego
 * cannot take now (Sweego off or suspended, a newsletter at the account cap or the
 * newsletter threshold, or a refusal) is left unacked, never sent through mx1,
 * and tried again at Sweego after a pause that grows on each try. It ends as
 * failed only after `maxWaitMs` from its first wait. Counts and ages only: no
 * message id, address or tenant, so the snapshot can go to a gauge as it is.
 *
 * Memory-only: a restart forgets the pauses and the ages (see
 * ../README.md#sweego-waits-sweegowaitsts).
 */
export interface SweegoWaitOptions {
  /** The first pause after a wait. */
  initialPauseMs: number;
  /** The longest pause between two tries. */
  maxPauseMs: number;
  /** The longest a newsletter may wait, counted from its first wait, before it ends as failed. */
  maxWaitMs: number;
  /** The longest a single email (a log-in link) may wait, from its first wait here. */
  maxSingleWaitMs: number;
}

export interface WaitSnapshot {
  /** Messages of Sweego customers waiting now. */
  count: number;
  /** Age of the oldest waiting message, in milliseconds; 0 when none waits. */
  oldestAgeMs: number;
  /** Messages that ended as failed after their longest wait, since start-up. */
  expired: number;
  /** Newsletters (bulk mail) of Sweego customers waiting now. */
  newsletters: number;
  /** Age of the oldest waiting newsletter, in milliseconds; 0 when none waits. */
  newsletterOldestAgeMs: number;
}

export interface SweegoWaits {
  /** True while the message is waiting out its pause: it is not tried yet. */
  isPaused(id: string, nowMs: number): boolean;
  /** True once the message has waited its longest time for its mail class. */
  isExpired(id: string, nowMs: number, mailClass: MailClass): boolean;
  /** Records that the message was left waiting at this offer; the next pause starts now. */
  waited(id: string, nowMs: number, mailClass: MailClass): void;
  /** The message reached an end (accepted, dropped or refused): it no longer waits. */
  done(id: string): void;
  /** The message ended as failed after its longest wait: it no longer waits, and it is counted. */
  expire(id: string): void;
  snapshot(nowMs: number): WaitSnapshot;
}

export const DEFAULT_PAUSE_INITIAL_MS = 30_000;
export const DEFAULT_PAUSE_MAX_MS = 15 * 60 * 1000;
/** Equal to the pin TTL: a message held at the account cap for a whole month is never expired by it. */
export const DEFAULT_WAIT_MAX_MS = DEFAULT_PIN_TTL_MS;
/** A log-in link is of no use after an hour: a single email waits at most this long at Sweego. */
export const DEFAULT_SINGLE_WAIT_MAX_MS = 60 * 60 * 1000;

/** The pause after the `attempts`-th wait: doubles from the first pause, never above the longest. */
export function pauseAfter(attempts: number, options: SweegoWaitOptions): number {
  const doubled = options.initialPauseMs * 2 ** Math.max(0, attempts - 1);
  return Math.min(options.maxPauseMs, doubled);
}

interface WaitEntry {
  since: number;
  attempts: number;
  nextAt: number;
  mailClass: MailClass;
}

export function createSweegoWaits(options: SweegoWaitOptions): SweegoWaits {
  if (
    !(options.initialPauseMs > 0) ||
    !(options.maxPauseMs >= options.initialPauseMs) ||
    !(options.maxWaitMs > 0) ||
    !(options.maxSingleWaitMs > 0)
  ) {
    throw new Error(
      'sweego waits: pauses and the longest wait must be positive, and the longest pause at least the first'
    );
  }
  const waiting = new Map<string, WaitEntry>();
  let expiredTotal = 0;

  return {
    isPaused(id, nowMs) {
      const entry = waiting.get(id);
      return entry !== undefined && nowMs < entry.nextAt;
    },
    isExpired(id, nowMs, mailClass) {
      const entry = waiting.get(id);
      const longest = mailClass === 'transactional' ? options.maxSingleWaitMs : options.maxWaitMs;
      return entry !== undefined && nowMs - entry.since >= longest;
    },
    waited(id, nowMs, mailClass) {
      const entry = waiting.get(id) ?? { since: nowMs, attempts: 0, nextAt: nowMs, mailClass };
      entry.attempts += 1;
      entry.nextAt = nowMs + pauseAfter(entry.attempts, options);
      waiting.set(id, entry);
    },
    done(id) {
      waiting.delete(id);
    },
    expire(id) {
      if (waiting.delete(id)) {
        expiredTotal += 1;
      }
    },
    snapshot(nowMs) {
      let oldest = 0;
      let newsletters = 0;
      let newsletterOldest = 0;
      for (const entry of waiting.values()) {
        const age = nowMs - entry.since;
        oldest = Math.max(oldest, age);
        if (entry.mailClass === 'bulk') {
          newsletters += 1;
          newsletterOldest = Math.max(newsletterOldest, age);
        }
      }
      return {
        count: waiting.size,
        oldestAgeMs: oldest,
        expired: expiredTotal,
        newsletters,
        newsletterOldestAgeMs: newsletterOldest,
      };
    },
  };
}
