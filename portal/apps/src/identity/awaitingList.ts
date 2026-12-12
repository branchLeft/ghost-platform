import type { AwaitingSignup } from 'ghost-platform-portal-data/identity-attacher';
import { serialiseAwaiting, writeWhole } from './files.js';

/** The one thing the list program needs of the database layer. */
export interface AwaitingSource {
  awaiting(): Promise<readonly AwaitingSignup[]>;
}

/**
 * Writes the work list: the sign-ups waiting for an identity organisation, as the database lists them,
 * to the file the identity command reads. It holds no identity credential and the file holds no
 * address, subject or name of a person: only the site name, the account and the key. The log says
 * how many and nothing of them. A list of none is still written, so the command sees an empty batch
 * and not a stale one.
 */
export async function writeAwaitingList(
  source: AwaitingSource,
  path: string,
  log: (line: string) => void,
  write: (path: string, text: string) => void = writeWhole
): Promise<number> {
  const waiting = await source.awaiting();
  write(
    path,
    serialiseAwaiting(
      waiting.map((w) => ({ accountId: w.accountId, siteName: w.siteName, signupKey: w.signupKey }))
    )
  );
  log(`identity: ${waiting.length} sign-up(s) waiting for an organisation`);
  return waiting.length;
}
