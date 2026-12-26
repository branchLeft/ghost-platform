import type { AttachClient } from './client.js';
import { ROLE_PROSPECT } from './desired.js';
import { ConfigError } from './errors.js';
import type { Action } from './reconcile.js';

/**
 * Gives each address on the owner's private account list a prospect login, with
 * an invitation. Only `FRONTDOOR_ACCOUNTS=listed` admits any address, and only
 * the addresses in `FRONTDOOR_ACCOUNT_LIST_FILE`. The login has no password: the
 * person sets their own from the invitation mail. Self-registration is untouched
 * (the sign-up forms stay off in the reconciler). Addresses are never printed.
 */

/** The calls the invite step makes; a subset of the attach client. */
export type InviteClient = Pick<
  AttachClient,
  | 'findGrant'
  | 'findUser'
  | 'usernameTaken'
  | 'findUserGrant'
  | 'createUserGrant'
  | 'createInvitableUser'
  | 'sendInvite'
>;

export interface InviteScope {
  readonly ownerOrgId: string;
  readonly projectId: string;
  readonly prospectOrgId: string;
}

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Zitadel states in which a login must not be given a new invitation or grant. */
const BLOCKED_STATES = new Set(['USER_STATE_LOCKED', 'USER_STATE_INACTIVE', 'USER_STATE_DELETED']);
/** A login made by this step and not yet given a password: the invitation is still owed. */
const UNSET_PASSWORD_STATE = 'USER_STATE_INITIAL';

/**
 * The addresses that may be invited, from the same two variables the front door
 * reads. Nothing unless `FRONTDOOR_ACCOUNTS` is exactly `listed`: `everyone` and
 * every other value invite nobody. A line that is not an address stops the run,
 * and the error never names the line.
 */
export function invitableAddresses(
  env: Readonly<Record<string, string | undefined>>,
  read: (path: string) => string
): readonly string[] {
  if (env['FRONTDOOR_ACCOUNTS'] !== 'listed') return [];
  const path = env['FRONTDOOR_ACCOUNT_LIST_FILE'];
  if (path === undefined || path === '') {
    throw new ConfigError(['FRONTDOOR_ACCOUNT_LIST_FILE is not set']);
  }
  const lines = read(path)
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== '');
  if (lines.some((line) => !ADDRESS.test(line))) {
    throw new ConfigError(['the account list holds a line that is not an address']);
  }
  return [...new Set(lines)];
}

/**
 * For each address: if it has no login, make one in the prospect organisation,
 * send the invitation, and give it the prospect role. If it has one, check it and
 * add the role if it is missing. An invitation is sent once: the role grant is
 * the last step, so a login with no grant is one whose invitation was never
 * completed, and only that case (or `resendInvites`, a deliberate re-run) sends
 * again while the person has not set a password. An address that is a login
 * anywhere else, or whose login is blocked or disagrees, is reported as drift and
 * left alone.
 */
export async function ensureProspectLogins(
  client: InviteClient,
  scope: InviteScope,
  addresses: readonly string[],
  resendInvites = false
): Promise<Action[]> {
  const actions: Action[] = [];
  if (addresses.length === 0) return actions;
  const projectGrant = await client.findGrant(scope.ownerOrgId, scope.projectId, scope.prospectOrgId);
  if (!projectGrant) {
    throw new Error('the prospect organisation holds no grant: run the reconciler first');
  }
  for (const [index, address] of addresses.entries()) {
    const name = `prospect login ${String(index + 1)}`;
    const existing = await client.findUser(scope.prospectOrgId, address);
    if (existing) {
      if (
        !existing.isHuman ||
        BLOCKED_STATES.has(existing.state) ||
        existing.email !== address
      ) {
        actions.push({ kind: 'user', name, status: 'drift', detail: 'login differs from the list' });
        continue;
      }
      const grant = await client.findUserGrant(scope.prospectOrgId, existing.id, scope.projectId);
      const notes: string[] = [];
      // No grant means the earlier run stopped before its last step, so its invitation (sent
      // before the grant) is owed. A grant present means it was sent: nothing again unless asked.
      if (existing.state === UNSET_PASSWORD_STATE && (!grant || resendInvites)) {
        await client.sendInvite(existing.id);
        notes.push('invitation sent');
      }
      if (!grant) {
        await client.createUserGrant(scope.prospectOrgId, existing.id, scope.projectId, projectGrant.id, [
          ROLE_PROSPECT,
        ]);
        notes.push('prospect role added');
      }
      actions.push(
        notes.length === 0
          ? { kind: 'user', name, status: 'unchanged' }
          : { kind: 'user', name, status: 'updated', detail: notes.join('; ') }
      );
      continue;
    }
    if (await client.usernameTaken(address)) {
      actions.push({ kind: 'user', name, status: 'drift', detail: 'name is a login elsewhere' });
      continue;
    }
    // No password: Zitadel never sees one, and the invitation lets the person set their own.
    const created = await client.createInvitableUser(scope.prospectOrgId, {
      username: address,
      givenName: 'Prospect',
      familyName: 'Visitor',
      email: address,
    });
    await client.sendInvite(created.id);
    await client.createUserGrant(scope.prospectOrgId, created.id, scope.projectId, projectGrant.id, [
      ROLE_PROSPECT,
    ]);
    actions.push({ kind: 'user', name, status: 'created', detail: 'invitation sent' });
  }
  return actions;
}
