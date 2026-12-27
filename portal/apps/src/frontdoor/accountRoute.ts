import { setTimeout as sleep } from 'node:timers/promises';
import {
  InvalidAccountRequestError,
  parseAccountRequest,
  type NewAccountRequest,
} from 'ghost-platform-portal-data/prospect';
import type { AccountVerdict } from './requestLimit.js';
import { ACCOUNT_FIELDS, ACCOUNT_RECEIVED, renderAccountForm } from './accountPage.js';

/**
 * The front door's account route, for someone who is not signed in: `GET /account`
 * shows the form and `POST /account` stores the request. It makes no account and
 * holds no key that could: a separate program with no public address does that.
 *
 * An address the setting does not accept is never stored, and is not sent to the
 * database. Its answer is the same as an accepted one's, in words and in time, so
 * the page tells nobody which addresses are accepted. An address that was sent enough
 * links today is treated the same way.
 */
export interface AccountPorts {
  /** Stores the request, or goes to the database with nothing to store. */
  requestAccount(row: NewAccountRequest | undefined): Promise<void>;
}

export interface AccountDeps {
  readonly ports: AccountPorts;
  /** Whether this address, as it is stored, may ask for an account. */
  readonly accepts: (address: string) => boolean;
  /** Counts this request, and says whether it is one too many for its address or its sender. */
  readonly limit: (address: string) => AccountVerdict;
  /** The seam for a test; by default a real pause. */
  readonly wait?: ((milliseconds: number) => Promise<unknown>) | undefined;
}

export interface AccountRequest {
  readonly method: string;
  readonly fields: Readonly<Record<string, string | undefined>>;
}

/** Every well-formed request is answered no sooner than this, well above what storing one takes. */
export const ANSWER_MS = 1000;

export async function handleAccount(
  request: AccountRequest,
  deps: AccountDeps
): Promise<{
  readonly status: number;
  readonly body: string;
  readonly retryAfterSeconds?: number;
}> {
  if (request.method === 'GET') return { status: 200, body: renderAccountForm() };
  if (request.method !== 'POST') return { status: 405, body: '' };

  const typed = {
    address: request.fields[ACCOUNT_FIELDS.address],
    givenName: request.fields[ACCOUNT_FIELDS.givenName],
    familyName: request.fields[ACCOUNT_FIELDS.familyName],
  };
  let row: NewAccountRequest;
  try {
    row = parseAccountRequest(typed);
  } catch (error) {
    if (!(error instanceof InvalidAccountRequestError)) throw error;
    return { status: 422, body: renderAccountForm(typed, error.field) };
  }
  const verdict = deps.limit(row.address);
  if (verdict !== 'skip' && 'retryAfterSeconds' in verdict) {
    return { status: 429, body: '', retryAfterSeconds: verdict.retryAfterSeconds };
  }
  const store = async (): Promise<void> => {
    try {
      await deps.ports.requestAccount(
        verdict !== 'skip' && deps.accepts(row.address) ? row : undefined
      );
    } catch (error) {
      // Nothing was stored, so no link will come: the address may ask again.
      if (verdict !== 'skip') verdict.giveBack();
      throw error;
    }
  };
  await Promise.all([store(), (deps.wait ?? sleep)(ANSWER_MS)]);
  return { status: 200, body: ACCOUNT_RECEIVED };
}
