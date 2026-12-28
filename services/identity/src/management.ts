import type {
  AttachClient,
  ExistingApplication,
  ExistingGrant,
  ExistingMember,
  ExistingPat,
  ExistingSmtp,
  ExistingUser,
  ExistingUserGrant,
  InviteCodeGenerator,
  LoginPolicyFields,
  PersonContact,
  Restrictions,
  ZitadelClient,
} from './client.js';
import type { DesiredApplication } from './desired.js';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

const DEFAULT_TIMEOUT_MS = 30000;
/** Users asked for at a time when listing an organisation's users. */
export const USER_PAGE_SIZE = 100;
/** More users than this in one organisation is not a list a person made: stop. */
const MAX_LISTED_USERS = 1_000_000;
const MAX_TIMER_MS = 2147483647;

export interface ManagementOptions {
  /** The instance's own origin, e.g. `http://localhost:8080` for a local
   * container or the sign-in service's `https://` name. */
  readonly baseUrl: string;
  /** Read per request so a rotated credential is picked up without a restart.
   * Never logged and never echoed into an error. */
  readonly token: () => string;
  readonly fetch: FetchLike;
  /** Limit for each request, in whole milliseconds from 1 to 2147483647.
   * Anything else falls back to 30000. */
  readonly timeoutMs?: number;
}

const timeoutOf = (requested: number | undefined): number =>
  requested !== undefined &&
  Number.isInteger(requested) &&
  requested >= 1 &&
  requested <= MAX_TIMER_MS
    ? requested
    : DEFAULT_TIMEOUT_MS;

/** Carries the status and the path only. A response body can echo request
 * fields, and a request can carry a credential-derived header. */
export class ZitadelApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(status: number, path: string) {
    super(`Zitadel answered ${status} for ${path}`);
    this.name = 'ZitadelApiError';
    this.status = status;
    this.path = path;
  }
}

export class ZitadelShapeError extends Error {
  constructor(path: string, expected: string) {
    super(`Zitadel's answer for ${path} did not contain ${expected}`);
    this.name = 'ZitadelShapeError';
  }
}

/** Raised when a request reaches its time limit, whether the fetch or the
 * answer body never settled. Carries the path and the limit only. */
export class ZitadelTimeoutError extends Error {
  readonly path: string;
  readonly timeoutMs: number;

  constructor(path: string, timeoutMs: number) {
    super(`Zitadel did not answer ${path} within ${timeoutMs} ms`);
    this.name = 'ZitadelTimeoutError';
    this.path = path;
    this.timeoutMs = timeoutMs;
  }
}

export type Json = Record<string, unknown>;

export function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

const INVITE_TEXT_PATH = '/admin/v1/text/message/invite_user/en';
const LOGIN_POLICY_PATH = '/admin/v1/policies/login';
const RESTRICTIONS_PATH = '/admin/v1/restrictions';
const INVITE_CODE_PATH = '/admin/v1/secretgenerators/SECRET_GENERATOR_TYPE_INVITE_CODE';

type LoginPolicyKind = 'boolean' | 'text' | 'duration' | 'passwordless';

/** The request fields of the default login policy, and how each is carried.
 * Typed over every key of LoginPolicyFields, so a field added there must be
 * listed here too; the one table drives both the read and the write. */
const LOGIN_POLICY_REQUEST: { readonly [K in keyof LoginPolicyFields]: LoginPolicyKind } = {
  allowUsernamePassword: 'boolean',
  allowRegister: 'boolean',
  allowExternalIdp: 'boolean',
  forceMfa: 'boolean',
  passwordlessType: 'passwordless',
  hidePasswordReset: 'boolean',
  ignoreUnknownUsernames: 'boolean',
  defaultRedirectUri: 'text',
  passwordCheckLifetime: 'duration',
  externalLoginCheckLifetime: 'duration',
  mfaInitSkipLifetime: 'duration',
  secondFactorCheckLifetime: 'duration',
  multiFactorCheckLifetime: 'duration',
  allowDomainDiscovery: 'boolean',
  disableLoginWithEmail: 'boolean',
  disableLoginWithPhone: 'boolean',
  forceMfaLocalOnly: 'boolean',
};

/** What an absent field means. The proto3 JSON leaves out a value at its default. */
const LOGIN_POLICY_ABSENT: Readonly<Record<LoginPolicyKind, boolean | string>> = {
  boolean: false,
  text: '',
  duration: '0s',
  passwordless: 'PASSWORDLESS_TYPE_NOT_ALLOWED',
};

/** Only the request fields are read: details, isDefault, the factors and the
 * identity providers are not carried, and any field added later is ignored. */
function readLoginPolicy(policy: Json, path: string): LoginPolicyFields {
  const read: Record<string, boolean | string> = {};
  for (const key of Object.keys(LOGIN_POLICY_REQUEST) as (keyof LoginPolicyFields)[]) {
    const kind = LOGIN_POLICY_REQUEST[key];
    const value = policy[key];
    if (value === undefined) {
      read[key] = LOGIN_POLICY_ABSENT[kind];
      continue;
    }
    const valid = kind === 'boolean' ? typeof value === 'boolean' : typeof value === 'string';
    if (!valid) throw new ZitadelShapeError(path, key);
    read[key] = value as boolean | string;
  }
  return read as unknown as LoginPolicyFields;
}

/** The whole request body: every request field, each as the caller holds it. */
function loginPolicyBody(policy: LoginPolicyFields): Record<string, boolean | string> {
  const body: Record<string, boolean | string> = {};
  for (const key of Object.keys(LOGIN_POLICY_REQUEST) as (keyof LoginPolicyFields)[]) {
    body[key] = policy[key];
  }
  return body;
}

export function results(body: Json, path: string): Json[] {
  const list = body['result'];
  // An empty search may omit the key entirely; anything else must be a list.
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new ZitadelShapeError(path, 'a result list');
  return list.map((entry) => {
    const record = asRecord(entry);
    if (!record) throw new ZitadelShapeError(path, 'object results');
    return record;
  });
}

export function requireString(body: Json, key: string, path: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) throw new ZitadelShapeError(path, key);
  return value;
}

const NAME_EQUALS = (name: string) => ({
  queries: [{ nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
});

async function untilAnswered<T>(
  signal: AbortSignal,
  path: string,
  timeoutMs: number,
  step: () => Promise<T>
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (signal.aborted) throw new ZitadelTimeoutError(path, timeoutMs);
    throw error;
  }
}

/** A body that is not JSON becomes the shape error. Node's parse error quotes part of
 * the body, which may be a token, so it is dropped rather than wrapped. */
async function readJson(response: { json(): Promise<unknown> }, path: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new ZitadelShapeError(path, 'a JSON object');
    throw error;
  }
}

/** One call to the service: a POST unless said otherwise, in the organisation named. */
export type Call = (path: string, body: unknown, orgId?: string, method?: string) => Promise<Json>;

export function caller(options: ManagementOptions): Call {
  const base = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;
  const timeoutMs = timeoutOf(options.timeoutMs);

  return async (path, body, orgId, method = 'POST') => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${options.token()}`,
    };
    if (orgId !== undefined) headers['x-zitadel-orgid'] = orgId;
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await untilAnswered(signal, path, timeoutMs, () =>
      options.fetch(`${base}${path}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(body),
        signal,
      })
    );
    if (!response.ok) throw new ZitadelApiError(response.status, path);
    const parsed = asRecord(
      await untilAnswered(signal, path, timeoutMs, () => readJson(response, path))
    );
    if (!parsed) throw new ZitadelShapeError(path, 'a JSON object');
    return parsed;
  };
}

/** Every human user of the organisation, as the service lists them, oldest first. */
export async function* humansOf(call: Call, orgId: string): AsyncGenerator<Json, void> {
  const path = '/management/v1/users/_search';
  const seen = new Set<string>();
  for (let offset = 0; ;) {
    const body = await call(
      path,
      {
        query: { offset: String(offset), limit: USER_PAGE_SIZE, asc: true },
        // Oldest first, so a user who signs up while this runs lands on a page not yet
        // read and never shifts one that was. Beside `query`, not in it: the service
        // drops a field it does not know without a word.
        sortingColumn: 'USER_FIELD_NAME_CREATION_DATE',
        queries: [{ typeQuery: { type: 'TYPE_HUMAN' } }],
      },
      orgId
    );
    const page = results(body, path);
    if (page.length === 0) return;
    let fresh = 0;
    for (const entry of page) {
      const id = requireString(entry, 'id', path);
      if (seen.has(id)) continue;
      seen.add(id);
      fresh += 1;
      yield entry;
    }
    // A server that ignores the offset would answer the first page for ever.
    if (fresh === 0 || seen.size > MAX_LISTED_USERS) {
      throw new ZitadelShapeError(path, 'a page of users not seen before');
    }
    offset += page.length;
    const total = Number(asRecord(body['details'])?.['totalResult']);
    if (Number.isFinite(total) && offset >= total) return;
  }
}

export function managementClient(options: ManagementOptions): ZitadelClient & AttachClient {
  const call = caller(options);

  // The server's name filter is a request, not a guarantee: the match is
  // re-checked here so a filter that is ignored cannot return another
  // organisation's resource.
  async function findByName(path: string, name: string, orgId?: string): Promise<Json | null> {
    const found = results(await call(path, NAME_EQUALS(name), orgId), path).filter(
      (entry) => entry['name'] === name
    );
    if (found.length > 1) throw new ZitadelShapeError(path, `one match for ${name}`);
    return found[0] ?? null;
  }

  return {
    async findOrg(name) {
      const path = '/admin/v1/orgs/_search';
      const entry = await findByName(path, name);
      return entry ? { id: requireString(entry, 'id', path) } : null;
    },
    async createOrg(name, id) {
      if (id !== undefined) {
        const path = '/v2/organizations';
        return { id: requireString(await call(path, { name, orgId: id }), 'organizationId', path) };
      }
      const path = '/management/v1/orgs';
      return { id: requireString(await call(path, { name }), 'id', path) };
    },
    async findProject(ownerOrgId, name) {
      const path = '/management/v1/projects/_search';
      const entry = await findByName(path, name, ownerOrgId);
      return entry ? { id: requireString(entry, 'id', path) } : null;
    },
    async createProject(ownerOrgId, name) {
      const path = '/management/v1/projects';
      const body = await call(
        path,
        {
          name,
          // Roles travel in the token, a user needs a role to sign in at all,
          // and an organisation needs a grant to use the project.
          projectRoleAssertion: true,
          projectRoleCheck: true,
          hasProjectCheck: true,
        },
        ownerOrgId
      );
      return { id: requireString(body, 'id', path) };
    },
    async listRoleKeys(ownerOrgId, projectId) {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/roles/_search`;
      return results(await call(path, {}, ownerOrgId), path).map((entry) =>
        requireString(entry, 'key', path)
      );
    },
    async createRole(ownerOrgId, projectId, key, displayName) {
      await call(
        `/management/v1/projects/${encodeURIComponent(projectId)}/roles`,
        { roleKey: key, displayName },
        ownerOrgId
      );
    },
    async findApplication(ownerOrgId, projectId, name): Promise<ExistingApplication | null> {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/apps/_search`;
      const entry = await findByName(path, name, ownerOrgId);
      if (!entry) return null;
      const oidc = asRecord(entry['oidcConfig']);
      if (!oidc) throw new ZitadelShapeError(path, 'an OIDC configuration');
      return {
        id: requireString(entry, 'id', path),
        clientId: requireString(oidc, 'clientId', path),
        redirectUris: asStringArray(oidc['redirectUris']),
        postLogoutRedirectUris: asStringArray(oidc['postLogoutRedirectUris']),
      };
    },
    async createApplication(ownerOrgId, projectId, application: DesiredApplication) {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/apps/oidc`;
      const body = await call(
        path,
        {
          name: application.name,
          redirectUris: application.redirectUris,
          postLogoutRedirectUris: application.postLogoutRedirectUris,
          responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
          appType: 'OIDC_APP_TYPE_WEB',
          // A public client with PKCE: no client secret exists to custody.
          authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
          version: 'OIDC_VERSION_1_0',
          devMode: application.devMode,
          accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
          accessTokenRoleAssertion: true,
          idTokenRoleAssertion: true,
          idTokenUserinfoAssertion: true,
        },
        ownerOrgId
      );
      return {
        id: requireString(body, 'appId', path),
        clientId: requireString(body, 'clientId', path),
      };
    },
    async findGrant(ownerOrgId, projectId, grantedOrgId): Promise<ExistingGrant | null> {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/grants/_search`;
      const matches = results(await call(path, {}, ownerOrgId), path).filter(
        (entry) => entry['grantedOrgId'] === grantedOrgId
      );
      if (matches.length > 1) throw new ZitadelShapeError(path, `one grant for ${grantedOrgId}`);
      const entry = matches[0];
      if (!entry) return null;
      return {
        id: requireString(entry, 'grantId', path),
        roleKeys: asStringArray(entry['grantedRoleKeys']),
      };
    },
    async createGrant(ownerOrgId, projectId, grantedOrgId, roleKeys) {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/grants`;
      const body = await call(path, { grantedOrgId, roleKeys }, ownerOrgId);
      return { id: requireString(body, 'grantId', path) };
    },
    async getInviteText() {
      const path = INVITE_TEXT_PATH;
      const text = asRecord((await call(path, undefined, undefined, 'GET'))['customText']);
      if (!text) throw new ZitadelShapeError(path, 'customText');
      const field = (key: string): string => (typeof text[key] === 'string' ? text[key] : '');
      return {
        title: field('title'),
        preHeader: field('preHeader'),
        subject: field('subject'),
        greeting: field('greeting'),
        text: field('text'),
        buttonText: field('buttonText'),
        footerText: field('footerText'),
      };
    },
    async setInviteText(text) {
      await call(INVITE_TEXT_PATH, text, undefined, 'PUT');
    },
    async listSmtp() {
      const path = '/admin/v1/smtp/_search';
      return results(await call(path, {}), path).map((entry): ExistingSmtp => ({
        id: requireString(entry, 'id', path),
        host: requireString(entry, 'host', path),
        senderAddress: requireString(entry, 'senderAddress', path),
        senderName: typeof entry['senderName'] === 'string' ? entry['senderName'] : '',
        user: typeof entry['user'] === 'string' ? entry['user'] : '',
        tls: entry['tls'] === true,
        description: typeof entry['description'] === 'string' ? entry['description'] : '',
        active: entry['state'] === 'SMTP_CONFIG_ACTIVE',
      }));
    },
    async createSmtp(smtp, password, description) {
      const path = '/admin/v1/smtp';
      const body = await call(path, {
        senderAddress: smtp.senderAddress,
        senderName: smtp.senderName,
        tls: smtp.tls,
        host: `${smtp.host}:${smtp.port}`,
        user: smtp.senderAddress,
        password,
        description,
      });
      return { id: requireString(body, 'id', path) };
    },
    async activateSmtp(id) {
      await call(`/admin/v1/smtp/${encodeURIComponent(id)}/_activate`, {});
    },
    async deleteSmtp(id) {
      await call(`/admin/v1/smtp/${encodeURIComponent(id)}`, {}, undefined, 'DELETE');
    },
    async findUser(ownerOrgId, userName): Promise<ExistingUser | null> {
      const path = '/management/v1/users/_search';
      const matches = results(
        await call(
          path,
          {
            queries: [{ userNameQuery: { userName, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
          },
          ownerOrgId
        ),
        path
      ).filter((entry) => entry['userName'] === userName);
      if (matches.length > 1) throw new ZitadelShapeError(path, `one user for ${userName}`);
      const entry = matches[0];
      if (!entry) return null;
      const human = asRecord(entry['human']);
      const profile = asRecord(human?.['profile']);
      const email = asRecord(human?.['email']);
      // Zitadel carries a machine user's description under `machine`, not at the top.
      const machine = asRecord(entry['machine']);
      return {
        id: requireString(entry, 'id', path),
        userName,
        isHuman: human !== null,
        state: typeof entry['state'] === 'string' ? entry['state'] : '',
        description: typeof machine?.['description'] === 'string' ? machine['description'] : '',
        email: typeof email?.['email'] === 'string' ? email['email'] : null,
        givenName: typeof profile?.['firstName'] === 'string' ? profile['firstName'] : '',
        familyName: typeof profile?.['lastName'] === 'string' ? profile['lastName'] : '',
      };
    },
    async listHumanUserIds(orgId): Promise<readonly string[]> {
      const ids: string[] = [];
      for await (const entry of humansOf(call, orgId)) ids.push(String(entry['id']));
      return ids;
    },
    async getPerson(orgId, userId): Promise<PersonContact | null> {
      const path = '/management/v1/users/_search';
      const matches = results(
        await call(path, { queries: [{ inUserIdsQuery: { userIds: [userId] } }] }, orgId),
        path
      ).filter((entry) => entry['id'] === userId);
      if (matches.length > 1) throw new ZitadelShapeError(path, 'one user for the id');
      const entry = matches[0];
      if (!entry) return null;
      const human = asRecord(entry['human']);
      const profile = asRecord(human?.['profile']);
      const email = asRecord(human?.['email']);
      return {
        isHuman: human !== null,
        state: typeof entry['state'] === 'string' ? entry['state'] : '',
        email: typeof email?.['email'] === 'string' ? email['email'] : null,
        emailVerified: email?.['isEmailVerified'] === true,
        givenName: typeof profile?.['firstName'] === 'string' ? profile['firstName'] : '',
        familyName: typeof profile?.['lastName'] === 'string' ? profile['lastName'] : '',
      };
    },
    async getUserMetadata(orgId, userId, key) {
      const path = `/management/v1/users/${encodeURIComponent(userId)}/metadata/_search`;
      const matches = results(
        await call(
          path,
          { queries: [{ keyQuery: { key, method: 'TEXT_QUERY_METHOD_EQUALS' } }] },
          orgId
        ),
        path
      ).filter((entry) => entry['key'] === key);
      if (matches.length > 1) throw new ZitadelShapeError(path, `one value for ${key}`);
      const entry = matches[0];
      if (!entry) return null;
      return Buffer.from(requireString(entry, 'value', path), 'base64').toString('utf8');
    },
    async setUserMetadata(orgId, userId, key, value) {
      await call(
        `/management/v1/users/${encodeURIComponent(userId)}/metadata/${encodeURIComponent(key)}`,
        { value: Buffer.from(value, 'utf8').toString('base64') },
        orgId
      );
    },
    async usernameTaken(userName) {
      const path = '/v2/users';
      const found = await call(path, {
        queries: [{ userNameQuery: { userName, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
      });
      return results(found, path).length > 0;
    },
    async createInvitableUser(orgId, user) {
      const path = '/v2/users/human';
      const body = await call(path, {
        organization: { orgId },
        username: user.username,
        profile: { givenName: user.givenName, familyName: user.familyName },
        // The address was verified when the visitor signed up; no password is
        // set, so the invitation is the only way in.
        email: { email: user.email, isVerified: true },
      });
      return { id: requireString(body, 'userId', path) };
    },
    async sendInvite(userId, urlTemplate) {
      await call(`/v2/users/${encodeURIComponent(userId)}/invite_code`, {
        sendCode: urlTemplate === undefined ? {} : { urlTemplate },
      });
    },
    async findUserGrant(orgId, userId, projectId): Promise<ExistingUserGrant | null> {
      const path = '/management/v1/users/grants/_search';
      const matches = results(
        await call(
          path,
          { queries: [{ userIdQuery: { userId } }, { projectIdQuery: { projectId } }] },
          orgId
        ),
        path
      ).filter((entry) => entry['userId'] === userId && entry['projectId'] === projectId);
      if (matches.length > 1) throw new ZitadelShapeError(path, 'one grant for the user');
      const entry = matches[0];
      if (!entry) return null;
      return {
        id: requireString(entry, 'id', path),
        projectGrantId: typeof entry['projectGrantId'] === 'string' ? entry['projectGrantId'] : '',
        roleKeys: asStringArray(entry['roleKeys']),
      };
    },
    async createUserGrant(orgId, userId, projectId, projectGrantId, roleKeys) {
      await call(
        `/management/v1/users/${encodeURIComponent(userId)}/grants`,
        { projectId, projectGrantId, roleKeys },
        orgId
      );
    },
    async getLoginPolicy() {
      const path = LOGIN_POLICY_PATH;
      const policy = asRecord((await call(path, undefined, undefined, 'GET'))['policy']);
      if (!policy) throw new ZitadelShapeError(path, 'a policy');
      return readLoginPolicy(policy, path);
    },
    async setLoginPolicy(policy) {
      await call(LOGIN_POLICY_PATH, loginPolicyBody(policy), undefined, 'PUT');
    },
    async getRestrictions(): Promise<Restrictions> {
      const body = await call(RESTRICTIONS_PATH, undefined, undefined, 'GET');
      return { disallowPublicOrgRegistration: body['disallowPublicOrgRegistration'] === true };
    },
    async setRestrictions(restrictions) {
      // Only the flag is sent: an absent allowed-languages list leaves them as they are.
      await call(
        RESTRICTIONS_PATH,
        { disallowPublicOrgRegistration: restrictions.disallowPublicOrgRegistration },
        undefined,
        'PUT'
      );
    },
    async createMachineUser(ownerOrgId, userName, name, description) {
      const path = '/management/v1/users/machine';
      const body = await call(
        path,
        { userName, name, description, accessTokenType: 'ACCESS_TOKEN_TYPE_BEARER' },
        ownerOrgId
      );
      return { id: requireString(body, 'userId', path) };
    },
    async findMember(orgId, userId): Promise<ExistingMember | null> {
      const path = '/management/v1/orgs/me/members/_search';
      const matches = results(
        await call(path, { queries: [{ userIdQuery: { userId } }] }, orgId),
        path
      ).filter((entry) => entry['userId'] === userId);
      if (matches.length > 1) throw new ZitadelShapeError(path, `one member for the user`);
      const entry = matches[0];
      if (!entry) return null;
      return { userId, roles: asStringArray(entry['roles']) };
    },
    async addMember(orgId, userId, roles) {
      await call('/management/v1/orgs/me/members', { userId, roles }, orgId);
    },
    async listPats(orgId, userId): Promise<readonly ExistingPat[]> {
      const path = `/management/v1/users/${encodeURIComponent(userId)}/pats/_search`;
      return results(await call(path, {}, orgId), path).map((entry) => ({
        id: requireString(entry, 'id', path),
        expirationDate: requireString(entry, 'expirationDate', path),
      }));
    },
    async createPat(orgId, userId, expirationDate) {
      const path = `/management/v1/users/${encodeURIComponent(userId)}/pats`;
      const body = await call(path, { expirationDate }, orgId);
      return {
        tokenId: requireString(body, 'tokenId', path),
        token: requireString(body, 'token', path),
      };
    },
    async deletePat(orgId, userId, tokenId) {
      await call(
        `/management/v1/users/${encodeURIComponent(userId)}/pats/${encodeURIComponent(tokenId)}`,
        {},
        orgId,
        'DELETE'
      );
    },
    async getInviteCodeGenerator(): Promise<InviteCodeGenerator> {
      const path = INVITE_CODE_PATH;
      const generator = asRecord(
        (await call(path, undefined, undefined, 'GET'))['secretGenerator']
      );
      if (!generator) throw new ZitadelShapeError(path, 'secretGenerator');
      return readInviteCodeGenerator(generator, path);
    },
    async setInviteCodeGenerator(generator) {
      await call(INVITE_CODE_PATH, generator, undefined, 'PUT');
    },
  };
}

/** Only the fields the write takes are read; an absent one is its proto default. */
function readInviteCodeGenerator(generator: Json, path: string): InviteCodeGenerator {
  const flag = (key: string): boolean => generator[key] === true;
  const length = generator['length'] === undefined ? 0 : Number(generator['length']);
  if (!Number.isInteger(length) || length < 0) throw new ZitadelShapeError(path, 'a length');
  const expiry = typeof generator['expiry'] === 'string' ? generator['expiry'] : '0s';
  return {
    length,
    expiry,
    includeLowerLetters: flag('includeLowerLetters'),
    includeUpperLetters: flag('includeUpperLetters'),
    includeDigits: flag('includeDigits'),
    includeSymbols: flag('includeSymbols'),
  };
}
