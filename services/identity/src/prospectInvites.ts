import type { AttachClient } from './client.js';
import { ROLE_PROSPECT } from './desired.js';
import { ConfigError } from './errors.js';
import { LoginAlreadyInitialisedError } from './management.js';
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
/**
 * The sign-up address derived from a listed address when that address already belongs to a login
 * in another organisation: the same mailbox with `+signup` added to the local part. Only listed
 * addresses are ever derived, and the front door admits this one for its listed address alone.
 */
export function signupAddress(address: string): string {
  const at = address.lastIndexOf('@');
  return `${address.slice(0, at)}+signup${address.slice(at)}`;
}

/** Zitadel states in which a login must not be given a new invitation or grant. */
const BLOCKED_STATES = new Set(['USER_STATE_LOCKED', 'USER_STATE_INACTIVE', 'USER_STATE_DELETED']);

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

/** Sends the invitation, or says false where Zitadel refuses one because the login already has a
 * password. Every other failure still stops the run. */
async function invited(client: InviteClient, userId: string): Promise<boolean> {
  try {
    await client.sendInvite(userId);
    return true;
  } catch (error) {
    if (error instanceof LoginAlreadyInitialisedError) return false;
    throw error;
  }
}

/**
 * For each address: if it has no login, make one in the prospect organisation,
 * send the invitation, and give it the prospect role. If it has one in the prospect
 * organisation, check it, then: with no prospect role grant the earlier run stopped
 * before its last step, so the invitation is sent again; with the grant it is sent
 * only on a deliberate re-run (`resendInvites`). The state is not used: Zitadel 4.19.4
 * reports a login with no password as ACTIVE, so it cannot tell whether a password is
 * set. A login that is blocked, not a human, or whose address differs is drift.
 * Zitadel refuses an invitation to a login that already has a password: that login is reported
 * and the run carries on. It is never granted the role; one with no grant is drift.
 * An address that is a login in any other organisation gets its derived sign-up address
 * (`signupAddress`) as the prospect login instead, with the same treatment. Only if that
 * derived address is also a login elsewhere is the address left alone: reported as satisfied,
 * with no grant and no invitation.
 */
export async function ensureProspectLogins(
  client: InviteClient,
  scope: InviteScope,
  addresses: readonly string[],
  resendInvites = false
): Promise<Action[]> {
  const actions: Action[] = [];
  if (addresses.length === 0) return actions;
  const projectGrant = await client.findGrant(
    scope.ownerOrgId,
    scope.projectId,
    scope.prospectOrgId
  );
  if (!projectGrant) {
    throw new Error('the prospect organisation holds no grant: run the reconciler first');
  }
  for (const [index, address] of addresses.entries()) {
    const name = `prospect login ${String(index + 1)}`;
    // The login made for this address: the address itself, or its derived sign-up address when the
    // address is already a login in another organisation. Never derived from anything else.
    let login = address;
    let existing = await client.findUser(scope.prospectOrgId, login);
    if (!existing && (await client.usernameTaken(address))) {
      login = signupAddress(address);
      existing = await client.findUser(scope.prospectOrgId, login);
    }
    if (existing) {
      if (!existing.isHuman || BLOCKED_STATES.has(existing.state) || existing.email !== login) {
        actions.push({
          kind: 'user',
          name,
          status: 'drift',
          detail: 'login differs from the list',
        });
        continue;
      }
      const grant = await client.findUserGrant(scope.prospectOrgId, existing.id, scope.projectId);
      const notes: string[] = [];
      if (!grant || resendInvites) {
        if (!(await invited(client, existing.id))) {
          actions.push(
            grant
              ? {
                  kind: 'user',
                  name,
                  status: 'unchanged',
                  detail: 'has a password: invitation not sent',
                }
              : {
                  kind: 'user',
                  name,
                  status: 'drift',
                  detail: 'has a password and no prospect role: not invited, role not added',
                }
          );
          continue;
        }
        notes.push('invitation sent');
      }
      if (!grant) {
        await client.createUserGrant(
          scope.prospectOrgId,
          existing.id,
          scope.projectId,
          projectGrant.id,
          [ROLE_PROSPECT]
        );
        notes.push('prospect role added');
      }
      actions.push(
        notes.length === 0
          ? { kind: 'user', name, status: 'unchanged' }
          : { kind: 'user', name, status: 'updated', detail: notes.join('; ') }
      );
      continue;
    }
    if (await client.usernameTaken(login)) {
      // Zitadel keeps user names unique across the instance, and the front door admits only
      // the prospect organisation, so this login cannot sign up here and no role would help.
      // Nothing is changed on it, and the apply is not failed for it.
      actions.push({
        kind: 'user',
        name,
        status: 'unchanged',
        detail: 'already a login in another organisation: no prospect login made, not invited',
      });
      continue;
    }
    // No password: Zitadel never sees one, and the invitation lets the person set their own.
    const created = await client.createInvitableUser(scope.prospectOrgId, {
      username: login,
      givenName: 'Prospect',
      familyName: 'Visitor',
      email: login,
    });
    await client.sendInvite(created.id);
    await client.createUserGrant(
      scope.prospectOrgId,
      created.id,
      scope.projectId,
      projectGrant.id,
      [ROLE_PROSPECT]
    );
    actions.push({ kind: 'user', name, status: 'created', detail: 'invitation sent' });
  }
  return actions;
}
