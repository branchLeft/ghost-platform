import type { ZitadelClient } from './client.js';
import { PROGRAM_ROLE, PROGRAM_USER_NAME } from './desired.js';
import { idPathOf, installKey, KEY_LIFETIME_MS, RENEW_WITHIN_MS } from './keyFile.js';
import type { AccountKeyOptions } from './keyFile.js';
import type { Action } from './reconcile.js';

/** Raised when a person, not this reconciler, holds the program's user name. It is
 * never adopted: the run stops. The message names no value. */
export class ProgramUserConflict extends Error {
  constructor() {
    super(
      `a person holds the user name ${PROGRAM_USER_NAME} in the prospect organisation: it is not adopted`
    );
    this.name = 'ProgramUserConflict';
  }
}

const ROLE_NAME = `${PROGRAM_USER_NAME} role`;
const KEY_NAME = `${PROGRAM_USER_NAME} key`;

/** Makes the program's machine user in the prospect organisation, gives it its one role,
 * and keeps a token for it in the key file. Each step is a `user` action. */
export async function ensureAccountMaker(
  client: ZitadelClient,
  orgId: string,
  options: AccountKeyOptions
): Promise<Action[]> {
  const actions: Action[] = [];
  const existing = await client.findUser(orgId, PROGRAM_USER_NAME);
  let userId: string;
  if (existing) {
    if (existing.isHuman) throw new ProgramUserConflict();
    userId = existing.id;
    actions.push({ kind: 'user', name: PROGRAM_USER_NAME, status: 'unchanged' });
  } else {
    userId = (await client.createMachineUser(orgId, PROGRAM_USER_NAME, 'account maker')).id;
    actions.push({ kind: 'user', name: PROGRAM_USER_NAME, status: 'created' });
  }

  const member = await client.findMember(orgId, userId);
  if (member === null) {
    await client.addMember(orgId, userId, [PROGRAM_ROLE]);
    actions.push({ kind: 'user', name: ROLE_NAME, status: 'created' });
  } else if (member.roles.length === 1 && member.roles[0] === PROGRAM_ROLE) {
    actions.push({ kind: 'user', name: ROLE_NAME, status: 'unchanged' });
  } else {
    // Someone else's roles are reported, not overwritten, and a key for a user that
    // holds more than it should is not made.
    actions.push({
      kind: 'user',
      name: ROLE_NAME,
      status: 'drift',
      detail: `holds [${member.roles.join(', ')}], expected [${PROGRAM_ROLE}]`,
    });
    actions.push({
      kind: 'user',
      name: KEY_NAME,
      status: 'drift',
      detail: 'not made while the role differs',
    });
    return actions;
  }

  actions.push(await ensureKey(client, orgId, userId, options));
  return actions;
}

/** Keeps a token whose id is in the id file, and that the key file holds. A renewal
 * is made when the key is missing or empty, when the id file names no token the
 * service holds, when that token has 30 days or less left, or when any other token of
 * the user is still held. The last one is what puts right a run that stopped part way:
 * the next run cannot tell which of the held tokens the key file holds, so it makes
 * a new one and removes the rest. */
async function ensureKey(
  client: ZitadelClient,
  orgId: string,
  userId: string,
  options: AccountKeyOptions
): Promise<Action> {
  const { path, files, random } = options;
  const now = options.now();
  const held = await client.listPats(orgId, userId);
  const keySize = files.size(path);
  const idText = files.read(idPathOf(path))?.trim() || null;
  const own = idText === null ? undefined : held.find((token) => token.id === idText);

  const reasons: string[] = [];
  if (keySize === null || keySize === 0) reasons.push('the key file is absent or empty');
  if (own === undefined) {
    reasons.push('the service holds no token the key file goes with');
  } else if (!(Date.parse(own.expirationDate) - now.getTime() > RENEW_WITHIN_MS)) {
    // Also when the date does not parse: an expiry that cannot be read is renewed.
    reasons.push('the key has 30 days or less to run');
  }
  if (held.some((token) => token.id !== idText)) reasons.push('other tokens of the user are held');
  if (reasons.length === 0) return { kind: 'user', name: KEY_NAME, status: 'unchanged' };

  const fresh = keySize === null && idText === null;
  const expirationDate = new Date(now.getTime() + KEY_LIFETIME_MS).toISOString();
  const made = await client.createPat(orgId, userId, expirationDate);
  // The key file and then the id file are replaced; only after that may a token go.
  installKey(files, path, made.token, made.tokenId, random);
  for (const stale of await client.listPats(orgId, userId)) {
    if (stale.id !== made.tokenId) await client.deletePat(orgId, userId, stale.id);
  }
  return {
    kind: 'user',
    name: KEY_NAME,
    status: fresh ? 'created' : 'updated',
    detail: reasons.join('; '),
  };
}
