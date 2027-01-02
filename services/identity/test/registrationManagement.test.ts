import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/management.js';
import { managementClient, ZitadelApiError, ZitadelShapeError } from '../src/management.js';
import type { LoginPolicyFields } from '../src/client.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function harness(answer: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = {
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(typeof init.body === 'string' ? init.body : 'null') as unknown,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const client = managementClient({ baseUrl: 'http://zitadel.test/', token: () => 'T0KEN', fetch });
  return { client, calls };
}

const POLICY_PATH = 'http://zitadel.test/admin/v1/policies/login';
const RESTRICTIONS_PATH = 'http://zitadel.test/admin/v1/restrictions';

/** The fields the update request takes, as the instance's proto defines them
 * (UpdateLoginPolicyRequest in proto/zitadel/admin.proto at v4.19.4). Written
 * out here, not imported, so a copy that drops one fails this test. */
const REQUEST_FIELDS = [
  'allowUsernamePassword',
  'allowRegister',
  'allowExternalIdp',
  'forceMfa',
  'passwordlessType',
  'hidePasswordReset',
  'ignoreUnknownUsernames',
  'defaultRedirectUri',
  'passwordCheckLifetime',
  'externalLoginCheckLifetime',
  'mfaInitSkipLifetime',
  'secondFactorCheckLifetime',
  'multiFactorCheckLifetime',
  'allowDomainDiscovery',
  'disableLoginWithEmail',
  'disableLoginWithPhone',
  'forceMfaLocalOnly',
];

/** Every request field set to a value that is not the default. */
const READ: LoginPolicyFields = {
  allowUsernamePassword: false,
  allowRegister: true,
  allowExternalIdp: true,
  forceMfa: true,
  passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED',
  hidePasswordReset: true,
  ignoreUnknownUsernames: true,
  defaultRedirectUri: 'https://example.test/home',
  passwordCheckLifetime: '3600s',
  externalLoginCheckLifetime: '7200s',
  mfaInitSkipLifetime: '86400s',
  secondFactorCheckLifetime: '18000s',
  multiFactorCheckLifetime: '43200s',
  allowDomainDiscovery: true,
  disableLoginWithEmail: true,
  disableLoginWithPhone: true,
  forceMfaLocalOnly: true,
};

/** The answer as the instance sends it: a false boolean is left out, and the
 * fields that are not request fields are there too. */
function policyAnswer(): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    ...READ,
    details: { sequence: '7', changeDate: '2026-12-01T00:00:00Z' },
    isDefault: true,
    secondFactors: ['SECOND_FACTOR_TYPE_OTP'],
    multiFactors: ['MULTI_FACTOR_TYPE_U2F_WITH_VERIFICATION'],
    idps: [{ idpId: 'idp-1' }],
    aFieldAddedLater: 'not in the request',
  };
  delete wire['allowUsernamePassword'];
  return wire;
}

describe('the login policy read', () => {
  it('reads the request fields and nothing else', async () => {
    const { client, calls } = harness(() => ({ body: { policy: policyAnswer() } }));
    expect(await client.getLoginPolicy()).toEqual(READ);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(POLICY_PATH);
    expect(calls[0]?.headers['authorization']).toBe('Bearer T0KEN');
  });

  it('reads an absent boolean as false and an absent duration as zero', async () => {
    const { client } = harness(() => ({ body: { policy: {} } }));
    expect(await client.getLoginPolicy()).toEqual({
      allowUsernamePassword: false,
      allowRegister: false,
      allowExternalIdp: false,
      forceMfa: false,
      passwordlessType: 'PASSWORDLESS_TYPE_NOT_ALLOWED',
      hidePasswordReset: false,
      ignoreUnknownUsernames: false,
      defaultRedirectUri: '',
      passwordCheckLifetime: '0s',
      externalLoginCheckLifetime: '0s',
      mfaInitSkipLifetime: '0s',
      secondFactorCheckLifetime: '0s',
      multiFactorCheckLifetime: '0s',
      allowDomainDiscovery: false,
      disableLoginWithEmail: false,
      disableLoginWithPhone: false,
      forceMfaLocalOnly: false,
    });
  });

  it('refuses an answer with no policy object', async () => {
    const { client } = harness(() => ({ body: {} }));
    await expect(client.getLoginPolicy()).rejects.toBeInstanceOf(ZitadelShapeError);
  });
});

describe('the login policy write', () => {
  it('sends exactly the request fields, each as it was read, with allowRegister false', async () => {
    const { client, calls } = harness((call) =>
      call.method === 'GET' ? { body: { policy: policyAnswer() } } : { body: { details: {} } }
    );
    const read = await client.getLoginPolicy();
    await client.setLoginPolicy({ ...read, allowRegister: false });
    const put = calls[1];
    expect(put?.method).toBe('PUT');
    expect(put?.url).toBe(POLICY_PATH);
    expect(put?.headers['authorization']).toBe('Bearer T0KEN');
    expect(Object.keys(put?.body as object).sort()).toEqual([...REQUEST_FIELDS].sort());
    expect(put?.body).toEqual({ ...READ, allowRegister: false });
  });

  it('a refused write fails with the path only, never the token', async () => {
    const { client } = harness(() => ({ status: 500, body: { message: 'T0KEN echoed' } }));
    let caught: unknown;
    try {
      await client.setLoginPolicy({ ...READ, allowRegister: false });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ZitadelApiError);
    expect(caught).toMatchObject({ status: 500, path: '/admin/v1/policies/login' });
    expect(String((caught as Error).message)).not.toContain('T0KEN');
  });
});

describe('the restrictions', () => {
  it('reads the public organisation registration setting', async () => {
    const { client, calls } = harness(() => ({
      body: { details: {}, disallowPublicOrgRegistration: true, allowedLanguages: ['en'] },
    }));
    expect(await client.getRestrictions()).toEqual({ disallowPublicOrgRegistration: true });
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(RESTRICTIONS_PATH);
  });

  it('reads an absent flag as false', async () => {
    const { client } = harness(() => ({ body: {} }));
    expect(await client.getRestrictions()).toEqual({ disallowPublicOrgRegistration: false });
  });

  it('sends only the flag, so the allowed languages are left as they are', async () => {
    const { client, calls } = harness(() => ({ body: { details: {} } }));
    await client.setRestrictions({ disallowPublicOrgRegistration: true });
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url).toBe(RESTRICTIONS_PATH);
    expect(calls[0]?.body).toEqual({ disallowPublicOrgRegistration: true });
  });
});
