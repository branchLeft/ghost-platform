import type {
  AttachClient,
  ExistingApplication,
  ExistingLabelPolicy,
  ExistingGrant,
  ExistingSmtp,
  ExistingUser,
  ExistingUserGrant,
  InviteText,
  LoginPolicyFields,
  LabelPolicyValues,
  MailType,
  PasswordComplexity,
  PersonContact,
  Restrictions,
  ZitadelClient,
} from './client.js';
import type { DesiredApplication } from './desired.js';

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | FormData;
    signal: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  /** Present on a real response; the asset read needs the bytes. */
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

/** A branding asset larger than this is not one the reconciler ever uploaded. */
export const MAX_ASSET_BYTES = 1 << 20;
/** Zitadel serves branding assets under this path; an asset URL is checked
 * against it before anything is fetched. */
const ASSET_PATH_PREFIX = '/assets/v1/';
const LABEL_PATH = '/admin/v1/policies/label';
const LABEL_UPLOAD_PATH = {
  logo: '/assets/v1/instance/policy/label/logo',
  font: '/assets/v1/instance/policy/label/font',
} as const;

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

/** Zitadel's id for refusing an invite code to a login that has a password
 * or another way to sign in already. */
const ALREADY_INITIALISED = 'COMMAND-EF34g';

/** Zitadel's id for refusing a label-policy write that changes nothing on the
 * draft. The write is not a failure: the draft already holds the values. Zitadel
 * translates the i18n key before the answer leaves, so the key never reaches the
 * body; the id is the text that does. */
const LABEL_NOT_CHANGED_ID = 'INSTANCE-28fHe';

export class LabelPolicyUnchangedError extends ZitadelApiError {
  constructor(status: number, path: string) {
    super(status, path);
    this.name = 'LabelPolicyUnchangedError';
  }
}

export class LoginAlreadyInitialisedError extends ZitadelApiError {
  constructor(status: number, path: string) {
    super(status, path);
    this.name = 'LoginAlreadyInitialisedError';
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

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

const LOGIN_TEXT_PATH = '/admin/v1/text/login/en';
const messageTextPath = (type: MailType): string => `/admin/v1/text/message/${type}/en`;

/** The seven mail fields of a message text, from the body the service returns. */
function readMessageText(path: string, body: Record<string, unknown>): InviteText {
  const text = asRecord(body['customText']);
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
}
const LOGIN_POLICY_PATH = '/admin/v1/policies/login';
const PASSWORD_COMPLEXITY_PATH = '/admin/v1/policies/password/complexity';
const RESTRICTIONS_PATH = '/admin/v1/restrictions';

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

function results(body: Json, path: string): Json[] {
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

function requireString(body: Json, key: string, path: string): string {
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

export function managementClient(options: ManagementOptions): ZitadelClient & AttachClient {
  const base = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;
  const timeoutMs = timeoutOf(options.timeoutMs);

  /** A multipart upload: the one call whose body is not JSON. The token,
   * time limit and error classes are those of `call`; the file's name and
   * bytes are never in an error. */
  async function upload(path: string, file: Uint8Array, contentType: string): Promise<void> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${options.token()}`,
    };
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file)], { type: contentType }), 'asset');
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await untilAnswered(signal, path, timeoutMs, () =>
      options.fetch(`${base}${path}`, { method: 'POST', headers, body: form, signal })
    );
    if (!response.ok) throw new ZitadelApiError(response.status, path);
    const drain = response.arrayBuffer;
    if (drain) await untilAnswered(signal, path, timeoutMs, () => drain.call(response));
  }

  /** An anonymous read of a served asset: Zitadel serves them without a
   * credential, so none is sent. Bounded in size and in time. */
  async function download(path: string): Promise<Uint8Array> {
    const headers: Record<string, string> = { accept: '*/*' };
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await untilAnswered(signal, path, timeoutMs, () =>
      options.fetch(`${base}${path}`, { method: 'GET', headers, signal })
    );
    if (!response.ok) throw new ZitadelApiError(response.status, path);
    const read = response.arrayBuffer;
    if (!read) throw new ZitadelShapeError(path, 'a readable body');
    const buffer = await untilAnswered(signal, path, timeoutMs, () => read.call(response));
    if (buffer.byteLength > MAX_ASSET_BYTES) {
      throw new ZitadelShapeError(path, 'an asset within the size limit');
    }
    return new Uint8Array(buffer);
  }

  async function call(
    path: string,
    body: unknown,
    orgId?: string,
    method = 'POST',
    onRefusal?: (answer: unknown, status: number) => ZitadelApiError | undefined
  ): Promise<Json> {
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
    if (!response.ok) {
      // A caller may name one refusal it can act on; the answer itself is never kept.
      const named = onRefusal?.(await response.json().catch(() => null), response.status);
      throw named ?? new ZitadelApiError(response.status, path);
    }
    const parsed = asRecord(await untilAnswered(signal, path, timeoutMs, () => response.json()));
    if (!parsed) throw new ZitadelShapeError(path, 'a JSON object');
    return parsed;
  }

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
    async updateApplication(ownerOrgId, projectId, applicationId, application: DesiredApplication) {
      const path = `/management/v1/projects/${encodeURIComponent(projectId)}/apps/${encodeURIComponent(applicationId)}/oidc_config`;
      await call(
        path,
        {
          redirectUris: application.redirectUris,
          postLogoutRedirectUris: application.postLogoutRedirectUris,
          responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
          appType: 'OIDC_APP_TYPE_WEB',
          authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
          version: 'OIDC_VERSION_1_0',
          devMode: application.devMode,
          accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
          accessTokenRoleAssertion: true,
          idTokenRoleAssertion: true,
          idTokenUserinfoAssertion: true,
        },
        ownerOrgId,
        'PUT'
      );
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
    async getMessageText(type) {
      const path = messageTextPath(type);
      return readMessageText(path, await call(path, undefined, undefined, 'GET'));
    },
    async setMessageText(type, text) {
      await call(messageTextPath(type), text, undefined, 'PUT');
    },
    async getLoginText() {
      const path = LOGIN_TEXT_PATH;
      const custom = asRecord((await call(path, undefined, undefined, 'GET'))['customText']);
      if (!custom) throw new ZitadelShapeError(path, 'customText');
      const texts: Record<string, Record<string, string>> = {};
      for (const [screen, value] of Object.entries(custom)) {
        if (screen === 'details' || screen === 'isDefault') continue;
        const fields = asRecord(value);
        if (!fields) continue;
        const strings: Record<string, string> = {};
        for (const [field, word] of Object.entries(fields)) {
          if (typeof word === 'string') strings[field] = word;
        }
        texts[screen] = strings;
      }
      return texts;
    },
    async setLoginText(texts) {
      await call(LOGIN_TEXT_PATH, { language: 'en', ...texts }, undefined, 'PUT');
    },
    async getActiveLabelPolicy(): Promise<ExistingLabelPolicy> {
      const policy = asRecord((await call(LABEL_PATH, undefined, undefined, 'GET'))['policy']);
      if (!policy) throw new ZitadelShapeError(LABEL_PATH, 'a label policy');
      const text = (key: string): string => {
        const value = policy[key];
        return typeof value === 'string' ? value : '';
      };
      return {
        primaryColor: text('primaryColor'),
        warnColor: text('warnColor'),
        backgroundColor: text('backgroundColor'),
        fontColor: text('fontColor'),
        primaryColorDark: text('primaryColorDark'),
        backgroundColorDark: text('backgroundColorDark'),
        warnColorDark: text('warnColorDark'),
        fontColorDark: text('fontColorDark'),
        hideLoginNameSuffix: policy['hideLoginNameSuffix'] === true,
        disableWatermark: policy['disableWatermark'] === true,
        themeMode: text('themeMode'),
        logoUrl: text('logoUrl'),
        fontUrl: text('fontUrl'),
      };
    },
    async updateLabelPolicy(values: LabelPolicyValues) {
      await call(LABEL_PATH, values, undefined, 'PUT', (answer, status) =>
        status === 400 && JSON.stringify(answer).includes(LABEL_NOT_CHANGED_ID)
          ? new LabelPolicyUnchangedError(status, LABEL_PATH)
          : undefined
      );
    },
    async uploadLabelAsset(kind, file, contentType) {
      await upload(LABEL_UPLOAD_PATH[kind], file, contentType);
    },
    async readLabelAsset(url) {
      if (url === '') return null;
      // Only the path is used: the bytes come from the configured sign-in
      // origin, never from whatever host the URL names.
      let path: string;
      try {
        path = new URL(url, base).pathname;
      } catch {
        throw new ZitadelShapeError('the asset URL', 'a URL');
      }
      if (!path.startsWith(ASSET_PATH_PREFIX)) {
        throw new ZitadelShapeError('the asset URL', 'a path under the assets prefix');
      }
      return download(path);
    },
    async activateLabelPolicy() {
      await call(`${LABEL_PATH}/_activate`, {});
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
      return {
        id: requireString(entry, 'id', path),
        userName,
        isHuman: human !== null,
        state: typeof entry['state'] === 'string' ? entry['state'] : '',
        email: typeof email?.['email'] === 'string' ? email['email'] : null,
        // Zitadel names the verified flag isEmailVerified, as getPerson reads it.
        emailVerified: email?.['isEmailVerified'] === true,
        givenName: typeof profile?.['firstName'] === 'string' ? profile['firstName'] : '',
        familyName: typeof profile?.['lastName'] === 'string' ? profile['lastName'] : '',
      };
    },
    async listHumanUserIds(orgId): Promise<readonly string[]> {
      const path = '/management/v1/users/_search';
      const ids: string[] = [];
      const seen = new Set<string>();
      for (let offset = 0; ;) {
        const body = await call(
          path,
          {
            query: {
              offset: String(offset),
              limit: USER_PAGE_SIZE,
              asc: true,
              // Oldest first, so a user who signs up while this runs lands on a
              // page not yet read and never shifts one that was.
              sortingColumn: 'USER_FIELD_NAME_CREATION_DATE',
            },
            queries: [{ typeQuery: { type: 'TYPE_HUMAN' } }],
          },
          orgId
        );
        const page = results(body, path);
        if (page.length === 0) break;
        let fresh = 0;
        for (const entry of page) {
          const id = requireString(entry, 'id', path);
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
            fresh += 1;
          }
        }
        // A server that ignores the offset would answer the first page for ever.
        if (fresh === 0 || ids.length > MAX_LISTED_USERS) {
          throw new ZitadelShapeError(path, 'a page of users not seen before');
        }
        offset += page.length;
        const total = Number(asRecord(body['details'])?.['totalResult']);
        if (Number.isFinite(total) && offset >= total) break;
      }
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
      const path = `/v2/users/${encodeURIComponent(userId)}/invite_code`;
      await call(
        path,
        { sendCode: urlTemplate === undefined ? {} : { urlTemplate } },
        undefined,
        'POST',
        (answer, status) =>
          status === 400 && JSON.stringify(answer).includes(ALREADY_INITIALISED)
            ? new LoginAlreadyInitialisedError(status, path)
            : undefined
      );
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
        // An empty projectGrantId means the project is in the user's own organisation.
        projectGrantId === '' ? { projectId, roleKeys } : { projectId, projectGrantId, roleKeys },
        orgId
      );
    },
    async updateUserGrant(orgId, userId, grantId, roleKeys) {
      await call(
        `/management/v1/users/${encodeURIComponent(userId)}/grants/${encodeURIComponent(grantId)}`,
        { roleKeys },
        orgId,
        'PUT'
      );
    },
    async getPasswordComplexity(): Promise<PasswordComplexity> {
      const path = PASSWORD_COMPLEXITY_PATH;
      const policy = asRecord((await call(path, undefined, undefined, 'GET'))['policy']);
      if (!policy) throw new ZitadelShapeError(path, 'a policy');
      // The proto3 JSON writes a uint64 as a string; an absent value is the default, zero.
      const length = policy['minLength'];
      const minLength =
        typeof length === 'number' ? length : typeof length === 'string' ? Number(length) : 0;
      if (!Number.isInteger(minLength) || minLength < 0) {
        throw new ZitadelShapeError(path, 'a whole minLength');
      }
      const flag = (key: string): boolean => {
        const value = policy[key];
        if (value === undefined) return false;
        if (typeof value !== 'boolean') throw new ZitadelShapeError(path, key);
        return value;
      };
      return {
        minLength,
        hasUppercase: flag('hasUppercase'),
        hasLowercase: flag('hasLowercase'),
        hasNumber: flag('hasNumber'),
        hasSymbol: flag('hasSymbol'),
      };
    },
    async setPasswordComplexity(policy) {
      await call(PASSWORD_COMPLEXITY_PATH, { ...policy }, undefined, 'PUT');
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
  };
}
