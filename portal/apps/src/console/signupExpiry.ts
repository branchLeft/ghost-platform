import type { ApprovalReconciler } from './approvalReconcile.js';
import type { SignupLock } from './signupLock.js';

/** The one thing the expiry needs of the owner's database layer. */
export interface SignupExpirer {
  expireSignups(): Promise<{ readonly freed: number; readonly heldBack: number }>;
}

/** What one tick did: sign-ups freed, and old ones kept because something else names them. */
export interface ExpiryOutcome {
  readonly freed: number;
  readonly heldBack: number;
  /** Why nothing was freed on this tick, when the tick left the database alone. */
  readonly skipped?: 'approvals-unreadable' | 'approvals-unwritten';
}

export interface SignupExpiry {
  /** Runs one tick; a tick already running is joined, not doubled. */
  run(): Promise<ExpiryOutcome>;
}

/**
 * Frees the sign-ups nobody approved or paid for in the term the database function holds
 * (`portal.expire_signups`, 30 days), so an abandoned name and place come back with no one
 * clicking anything.
 *
 * The database function sees only the approvals the database holds. The approval API can hold one
 * the database does not (a lost write), and freeing that customer would be wrong. So a tick is
 * this, in this order, with nothing else sending an approval meanwhile (the lock):
 *
 *   1. read everything the API holds, from now (`fresh`, never a pass that began earlier);
 *   2. write every approval not yet in the database;
 *   3. only if the API was read and every approval is written, ask the database to free.
 *
 * If the API cannot be read, or an approval is left unwritten, nothing is freed on this tick and
 * the next tries again. An approval for a sign-up that is already gone is not a reason to wait: it
 * is reported by the reconciler and can protect nothing. The function takes no argument, so
 * nothing here can shorten the term, and the log carries counts and never a name.
 */
export function createSignupExpiry(
  db: SignupExpirer,
  reconciler: ApprovalReconciler,
  lock: SignupLock,
  log: (line: string) => void
): SignupExpiry {
  let running: Promise<ExpiryOutcome> | undefined;

  async function tick(): Promise<ExpiryOutcome> {
    return lock.exclusive(async () => {
      let reconciled;
      try {
        reconciled = await reconciler.fresh();
      } catch {
        log('SignupExpiry skipped: the approvals could not be read');
        return { freed: 0, heldBack: 0, skipped: 'approvals-unreadable' };
      }
      if (reconciled.failed > 0) {
        log(`SignupExpiry skipped: ${String(reconciled.failed)} approval(s) not yet written`);
        return { freed: 0, heldBack: 0, skipped: 'approvals-unwritten' };
      }
      // An approval waiting for payment, a name, a sign-in or a host is held back by the database,
      // not written: it holds the expiry back exactly as a failed one does.
      const waiting = Object.values(reconciled.waiting ?? {}).reduce(
        (sum, count) => sum + (count ?? 0),
        0
      );
      if (waiting > 0) {
        log(`SignupExpiry skipped: ${String(waiting)} approval(s) not yet written`);
        return { freed: 0, heldBack: 0, skipped: 'approvals-unwritten' };
      }
      const outcome = await db.expireSignups();
      if (outcome.freed > 0 || outcome.heldBack > 0) {
        log(`SignupExpiry freed ${String(outcome.freed)}, held back ${String(outcome.heldBack)}`);
      }
      return outcome;
    });
  }

  return {
    run() {
      running ??= tick().finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
