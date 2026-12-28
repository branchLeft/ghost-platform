import { ROLE_PROSPECT } from './desired.js';
import {
  ZitadelApiError,
  ZitadelShapeError,
  asRecord,
  caller,
  humansOf,
  requireString,
  results,
} from './management.js';
import type { Json, ManagementOptions } from './management.js';

/**
 * What the program that makes strangers their accounts may ask of the identity service, and no
 * more: it works in the one organisation prospects sign up into, on accounts it made itself.
 * No error carries an address or a name.
 */

/** Marks an account this program made. Only an account that carries it is ever removed. */
const MADE_BY_REQUEST = 'made-by-account-request';
const USERS = '/management/v1/users/_search';
/** The longest user name the service has; it answers a search for a longer one with an error. */
const USER_NAME_MAX = 200;
/** The service's own page for an invitation: the one its email links to. */
const INVITATION_PAGE = '/ui/login/user/invite';

export interface AccountsOptions extends ManagementOptions {
  /** The organisation prospects sign up into. */
  readonly orgId: string;
  readonly projectId: string;
}

export interface Account {
  readonly id: string;
  readonly createdAt: Date;
  /** Whether the person has shown that the address is theirs. */
  readonly confirmed: boolean;
}

/** The user name is the address. */
export interface NewAccount {
  readonly address: string;
  readonly givenName: string;
  readonly familyName: string;
}

export interface AccountsClient {
  find(address: string): Promise<Account | null>;
  /** The accounts made before `time` whose address nobody has confirmed. */
  unconfirmedBefore(time: Date): Promise<readonly Account[]>;
  /**
   * Makes an account nobody can sign in to yet, gives it the prospect role and sends the one
   * invitation: choosing a password from its link is what confirms the address. False when the
   * service will not have the address, now or later: it is somebody's user name in another
   * organisation, or not a name it allows.
   *
   * With `keepLink` the invitation is not sent: it is given the link instead, for a test
   * address, whose mail nobody receives. The link is as good as a password; never log it.
   */
  make(account: NewAccount, keepLink?: (link: string) => Promise<void>): Promise<boolean>;
  /**
   * Removes an account this program made and nobody has finished. False, and nothing removed,
   * when it is confirmed, can be signed in to, or was made some other way.
   */
  removeUnfinished(account: Account): Promise<boolean>;
}

/** An answer that will not change by asking again: the name is taken (409) or not allowed (400). */
const isRefusal = (error: unknown): boolean =>
  error instanceof ZitadelApiError && (error.status === 409 || error.status === 400);

function accountOf(entry: Json): Account {
  const details = asRecord(entry['details']) ?? {};
  const createdAt = new Date(requireString(details, 'creationDate', USERS));
  if (Number.isNaN(createdAt.getTime())) throw new ZitadelShapeError(USERS, 'a creation date');
  return {
    id: requireString(entry, 'id', USERS),
    createdAt,
    confirmed: asRecord(asRecord(entry['human'])?.['email'])?.['isEmailVerified'] === true,
  };
}

export function accountsClient(options: AccountsOptions): AccountsClient {
  const { orgId, projectId } = options;
  const call = caller(options);
  const user = (id: string) => `/management/v1/users/${encodeURIComponent(id)}`;

  /** The grant that lets this organisation use the project, and only with the prospect role in it. */
  async function projectGrant(): Promise<string> {
    const path = '/management/v1/granted_projects/_search';
    const found = results(await call(path, {}, orgId), path).filter(
      (entry) =>
        entry['projectId'] === projectId &&
        Array.isArray(entry['grantedRoleKeys']) &&
        entry['grantedRoleKeys'].includes(ROLE_PROSPECT)
    );
    if (found.length !== 1) throw new ZitadelShapeError(path, 'one grant of the prospect role');
    return requireString(found[0]!, 'grantId', path);
  }

  async function madeHere(id: string): Promise<boolean> {
    const path = `${user(id)}/metadata/_search`;
    const queries = [{ keyQuery: { key: MADE_BY_REQUEST, method: 'TEXT_QUERY_METHOD_EQUALS' } }];
    const found = results(await call(path, { queries }, orgId), path);
    return found.some((entry) => entry['key'] === MADE_BY_REQUEST);
  }

  /** Any password, passkey or outside log-in. An answer that does not say counts as one. */
  async function canSignIn(id: string): Promise<boolean> {
    const path = `/v2/users/${encodeURIComponent(id)}/authentication_methods`;
    const body = await call(path, undefined, orgId, 'GET');
    if (asRecord(body['details']) === null) throw new ZitadelShapeError(path, 'list details');
    const methods = body['authMethodTypes'];
    return methods !== undefined && !(Array.isArray(methods) && methods.length === 0);
  }

  /**
   * Read at the last moment: this one read makes the service bring its list up to date first,
   * while the others may be a moment behind a person who is finishing the account now.
   */
  async function finishedNow(id: string): Promise<boolean> {
    const path = `/v2/users/${encodeURIComponent(id)}`;
    const person = asRecord((await call(path, undefined, orgId, 'GET'))['user']);
    const human = asRecord(person?.['human']);
    const email = asRecord(human?.['email']);
    if (human === null || email === null) throw new ZitadelShapeError(path, 'an email');
    if ((human['passwordChanged'] ?? null) !== null) return true;
    return email['isVerified'] !== undefined && email['isVerified'] !== false;
  }

  return {
    async find(address) {
      // Nobody can have it. Making it is then refused, which ends the request.
      if ([...address].length > USER_NAME_MAX) return null;
      const queries = [
        { userNameQuery: { userName: address, method: 'TEXT_QUERY_METHOD_EQUALS' } },
      ];
      const found = results(await call(USERS, { queries }, orgId), USERS).filter(
        (entry) => entry['userName'] === address
      );
      if (found.length > 1) throw new ZitadelShapeError(USERS, 'one user for the name');
      return found[0] === undefined ? null : accountOf(found[0]);
    },
    async unconfirmedBefore(time) {
      const old: Account[] = [];
      for await (const entry of humansOf(call, orgId)) {
        const account = accountOf(entry);
        if (account.createdAt < time && !account.confirmed) old.push(account);
      }
      return old;
    },
    async make({ address, givenName, familyName }, keepLink) {
      const projectGrantId = await projectGrant();
      const path = '/v2/users/human';
      let id: string;
      try {
        const body = await call(path, {
          organization: { orgId },
          username: address,
          profile: { givenName, familyName },
          // The code is asked for and dropped: otherwise the service sends a second email.
          email: { email: address, returnCode: {} },
          metadata: [{ key: MADE_BY_REQUEST, value: Buffer.from('yes').toString('base64') }],
        });
        id = requireString(body, 'userId', path);
      } catch (error) {
        if (isRefusal(error)) return false;
        throw error;
      }
      const role = { projectId, projectGrantId, roleKeys: [ROLE_PROSPECT] };
      await call(`${user(id)}/grants`, role, orgId);
      const invitation = `/v2/users/${encodeURIComponent(id)}/invite_code`;
      if (keepLink === undefined) {
        await call(invitation, { sendCode: {} });
        return true;
      }
      const code = requireString(
        await call(invitation, { returnCode: {} }),
        'inviteCode',
        invitation
      );
      const link = new URL(INVITATION_PAGE, options.baseUrl);
      link.search = String(
        new URLSearchParams({ userID: id, loginname: address, code, orgID: orgId })
      );
      await keepLink(link.href);
      return true;
    },
    async removeUnfinished({ id, confirmed }) {
      if (confirmed || !(await madeHere(id)) || (await canSignIn(id))) return false;
      if (await finishedNow(id)) return false;
      await call(user(id), {}, orgId, 'DELETE');
      return true;
    },
  };
}
