import type {
  AccountMakerDb,
  WaitingAccountRequest,
} from 'ghost-platform-portal-data/account-maker';
import type { AccountsClient } from 'ghost-platform-identity/dist/index.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Requests handled in one pass; the rest wait for the next. */
export const REQUESTS_PER_PASS = 50;
/** One address is sent at most one link in this time, whoever asks and however often. */
export const LINK_EVERY_MS = 10 * MINUTE_MS;
/** A request the pass could not handle in this time is deleted: nobody's name is kept for ever. */
export const GIVE_UP_AFTER_MS = DAY_MS;
/** An account nobody has finished is removed after this. Its link has stopped working by then. */
export const UNFINISHED_KEPT_MS = 7 * DAY_MS;

export interface AccountPassDeps {
  readonly requests: Pick<AccountMakerDb, 'waiting' | 'remove'>;
  readonly accounts: AccountsClient;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}

/** What became of a request. All but `later` end with the request deleted. */
type Outcome =
  /** The account is made and its link sent. */
  | 'made'
  /** The address has an account that can be signed in to; nothing is sent. */
  | 'known'
  /** A link went out moments ago, for an earlier request. */
  | 'recent'
  /** The log-in service will not have the address. */
  | 'refused'
  /** Made for this very request by a pass that stopped half-way. It is tried again. */
  | 'later';

export type AccountPassCounts = Record<Outcome | 'failed' | 'expired' | 'removed', number>;

/**
 * One pass: an account for each stranger who asked, oldest first, and the accounts nobody
 * finished removed. Runs must not overlap; the timer that starts them sees to that.
 *
 * A request that fails stays for the next pass, and does not stop the ones after it. The log
 * has counts and the names of errors, never an address, a name or an id.
 */
export async function runAccountPass(deps: AccountPassDeps): Promise<AccountPassCounts> {
  const { requests, accounts, nowMs, log } = deps;
  const counts: AccountPassCounts = {
    made: 0,
    known: 0,
    recent: 0,
    refused: 0,
    later: 0,
    failed: 0,
    expired: 0,
    removed: 0,
  };
  const failed = (step: string, error: unknown): void => {
    counts.failed += 1;
    const name = error instanceof Error ? error.name : 'non-error';
    log(JSON.stringify({ event: 'account_step_failed', step, error: name }));
  };

  for (const request of await requests.waiting(REQUESTS_PER_PASS)) {
    try {
      const outcome = await handle(request, accounts, nowMs());
      if (outcome !== 'later') await requests.remove(request.address);
      counts[outcome] += 1;
    } catch (error) {
      failed('request', error);
      if (nowMs() - request.requestedAt.getTime() < GIVE_UP_AFTER_MS) continue;
      try {
        await requests.remove(request.address);
        counts.expired += 1;
      } catch (again) {
        failed('expire', again);
      }
    }
  }

  try {
    const old = await accounts.unconfirmedBefore(new Date(nowMs() - UNFINISHED_KEPT_MS));
    for (const account of old) {
      try {
        if (await accounts.removeUnfinished(account)) counts.removed += 1;
      } catch (error) {
        failed('remove', error);
      }
    }
  } catch (error) {
    failed('list', error);
  }

  log(JSON.stringify({ event: 'account_pass', ...counts }));
  return counts;
}

/**
 * An account that was asked for again and never finished is removed and made afresh: the new
 * names count, and the old link stops working.
 */
async function handle(
  request: WaitingAccountRequest,
  accounts: AccountsClient,
  now: number
): Promise<Outcome> {
  const existing = await accounts.find(request.address);
  if (existing !== null) {
    const made = existing.createdAt.getTime();
    if (now - made < LINK_EVERY_MS) {
      return made < request.requestedAt.getTime() ? 'recent' : 'later';
    }
    if (!(await accounts.removeUnfinished(existing))) return 'known';
  }
  return (await accounts.make(request)) ? 'made' : 'refused';
}
