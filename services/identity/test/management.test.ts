import { afterEach, describe, expect, it, vi } from 'vitest';
import { desiredState } from '../src/desired.js';
import { validateConfig } from '../src/config.js';
import {
  managementClient,
  ZitadelApiError,
  ZitadelShapeError,
  ZitadelTimeoutError,
} from '../src/management.js';
import type { FetchLike } from '../src/management.js';
import { HOSTNAMES } from './fakes.js';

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
      body: JSON.parse(init.body ?? 'null') as unknown,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const client = managementClient({ baseUrl: 'http://zitadel.test/', token: () => 'T0KEN', fetch });
  return { client, calls };
}

const app = desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: [] })).applications[1]!;

describe('managementClient', () => {
  it('sends the bearer token, the org header and a JSON body, and finds an org by exact name', async () => {
    const { client, calls } = harness(() => ({
      body: { result: [{ id: 'o1', name: 'tenant-a' }] },
    }));
    expect(await client.findOrg('tenant-a')).toEqual({ id: 'o1' });
    expect(calls[0]?.url).toBe('http://zitadel.test/admin/v1/orgs/_search');
    expect(calls[0]?.headers['authorization']).toBe('Bearer T0KEN');
    expect(calls[0]?.headers['x-zitadel-orgid']).toBeUndefined();
  });

  it('does not trust the server-side filter: another org’s record is not a match', async () => {
    const { client } = harness(() => ({ body: { result: [{ id: 'o9', name: 'tenant-b' }] } }));
    expect(await client.findOrg('tenant-a')).toBeNull();
  });

  it('treats an absent result list as no match, and refuses two matches', async () => {
    expect(await harness(() => ({ body: {} })).client.findOrg('x')).toBeNull();
    const dup = harness(() => ({
      body: {
        result: [
          { id: '1', name: 'x' },
          { id: '2', name: 'x' },
        ],
      },
    }));
    await expect(dup.client.findOrg('x')).rejects.toBeInstanceOf(ZitadelShapeError);
  });

  it('creates an organisation and returns its id', async () => {
    const { client, calls } = harness(() => ({ body: { id: 'new' } }));
    expect(await client.createOrg('tenant-a')).toEqual({ id: 'new' });
    expect(calls[0]?.body).toEqual({ name: 'tenant-a' });
  });

  it('scopes project calls to the owner organisation and sets the role and grant checks', async () => {
    const { client, calls } = harness((call) =>
      call.url.endsWith('_search') ? { body: { result: [] } } : { body: { id: 'p1' } }
    );
    expect(await client.findProject('owner-1', 'portal')).toBeNull();
    expect(await client.createProject('owner-1', 'portal')).toEqual({ id: 'p1' });
    expect(calls.every((c) => c.headers['x-zitadel-orgid'] === 'owner-1')).toBe(true);
    expect(calls[1]?.body).toMatchObject({
      projectRoleAssertion: true,
      projectRoleCheck: true,
      hasProjectCheck: true,
    });
  });

  it('lists and creates roles', async () => {
    const { client, calls } = harness((call) =>
      call.url.endsWith('_search') ? { body: { result: [{ key: 'owner' }] } } : { body: {} }
    );
    expect(await client.listRoleKeys('o', 'p')).toEqual(['owner']);
    await client.createRole('o', 'p', 'tenant-admin', 'TENANT ADMINISTRATOR');
    expect(calls[1]?.body).toEqual({
      roleKey: 'tenant-admin',
      displayName: 'TENANT ADMINISTRATOR',
    });
  });

  it('refuses a role without a key', async () => {
    const { client } = harness(() => ({ body: { result: [{}] } }));
    await expect(client.listRoleKeys('o', 'p')).rejects.toBeInstanceOf(ZitadelShapeError);
  });

  it('reads an application’s client id and redirect URIs', async () => {
    const { client } = harness(() => ({
      body: {
        result: [
          {
            id: 'a1',
            name: app.name,
            oidcConfig: { clientId: 'c1', redirectUris: ['u'], postLogoutRedirectUris: ['v', 3] },
          },
        ],
      },
    }));
    expect(await client.findApplication('o', 'p', app.name)).toEqual({
      id: 'a1',
      clientId: 'c1',
      redirectUris: ['u'],
      postLogoutRedirectUris: ['v'],
    });
  });

  it('tolerates missing URI lists and refuses an application with no OIDC configuration', async () => {
    const lax = harness(() => ({
      body: { result: [{ id: 'a', name: 'n', oidcConfig: { clientId: 'c' } }] },
    }));
    expect((await lax.client.findApplication('o', 'p', 'n'))?.redirectUris).toEqual([]);
    const none = harness(() => ({ body: { result: [{ id: 'a', name: 'n' }] } }));
    await expect(none.client.findApplication('o', 'p', 'n')).rejects.toBeInstanceOf(
      ZitadelShapeError
    );
    expect(
      await harness(() => ({ body: { result: [] } })).client.findApplication('o', 'p', 'n')
    ).toBeNull();
  });

  it('creates a public PKCE client with code flow only and no implicit grant', async () => {
    const { client, calls } = harness(() => ({ body: { appId: 'a1', clientId: 'c1' } }));
    expect(await client.createApplication('o', 'p', app)).toEqual({ id: 'a1', clientId: 'c1' });
    expect(calls[0]?.body).toMatchObject({
      redirectUris: app.redirectUris,
      responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
      grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
      authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
      devMode: false,
    });
  });

  it('finds a grant by the organisation it was granted to, and creates one', async () => {
    const body = {
      result: [{ grantId: 'g1', grantedOrgId: 'o2', grantedRoleKeys: ['tenant-admin'] }],
    };
    const { client, calls } = harness((call) =>
      call.url.endsWith('_search') ? { body } : { body: { grantId: 'g9' } }
    );
    expect(await client.findGrant('o', 'p', 'o2')).toEqual({
      id: 'g1',
      roleKeys: ['tenant-admin'],
    });
    expect(await client.findGrant('o', 'p', 'o3')).toBeNull();
    expect(await client.createGrant('o', 'p', 'o3', ['tenant-admin'])).toEqual({ id: 'g9' });
    expect(calls[2]?.body).toEqual({ grantedOrgId: 'o3', roleKeys: ['tenant-admin'] });
  });

  it('refuses two grants for one organisation', async () => {
    const entry = { grantId: 'g', grantedOrgId: 'o2', grantedRoleKeys: [] };
    const { client } = harness(() => ({ body: { result: [entry, entry] } }));
    await expect(client.findGrant('o', 'p', 'o2')).rejects.toBeInstanceOf(ZitadelShapeError);
  });

  it('raises the status and path, and never the token or the response body', async () => {
    const { client } = harness(() => ({ status: 403, body: { message: 'Bearer T0KEN leaked' } }));
    const error = await client.createOrg('x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect((error as ZitadelApiError).status).toBe(403);
    expect((error as Error).message).toBe('Zitadel answered 403 for /management/v1/orgs');
    expect((error as Error).message).not.toContain('T0KEN');
  });

  it('refuses a body that is not an object, or a result that is not a list of objects', async () => {
    await expect(harness(() => ({ body: [] })).client.createOrg('x')).rejects.toBeInstanceOf(
      ZitadelShapeError
    );
    await expect(
      harness(() => ({ body: { result: 'no' } })).client.findOrg('x')
    ).rejects.toBeInstanceOf(ZitadelShapeError);
    await expect(
      harness(() => ({ body: { result: [1] } })).client.findOrg('x')
    ).rejects.toBeInstanceOf(ZitadelShapeError);
    await expect(harness(() => ({ body: {} })).client.createOrg('x')).rejects.toBeInstanceOf(
      ZitadelShapeError
    );
  });

  it('reads a machine user’s description and state, and a human has none', async () => {
    const { client } = harness(() => ({
      body: {
        result: [
          {
            id: 'm1',
            userName: 'account-maker',
            state: 'USER_STATE_ACTIVE',
            machine: { name: 'account maker', description: 'branchleft-managed' },
          },
        ],
      },
    }));
    expect(await client.findUser('org', 'account-maker')).toEqual({
      id: 'm1',
      userName: 'account-maker',
      isHuman: false,
      state: 'USER_STATE_ACTIVE',
      description: 'branchleft-managed',
      email: null,
      givenName: '',
      familyName: '',
    });
    const { client: other } = harness(() => ({
      body: { result: [{ id: 'h1', userName: 'a', state: 'USER_STATE_INACTIVE', human: {} }] },
    }));
    expect(await other.findUser('org', 'a')).toMatchObject({
      isHuman: true,
      state: 'USER_STATE_INACTIVE',
      description: '',
    });
  });

  it('turns a malformed answer into the shape error, with none of the answer in it', async () => {
    // Made at run time from parts, so no secret scanner reads it in the source.
    const secret = ['pat', 'MADE', 'UP', '4242'].join('-');
    const client = clientWith(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        // Node's own parse error quotes the text it fails on.
        JSON.parse(`{"token": "${secret}", broken`);
        return {};
      },
    }));
    const error = await failureOf(client.createOrg('x'));
    expect(error).toBeInstanceOf(ZitadelShapeError);
    expect((error as Error).message).not.toContain(secret);
    expect(String((error as Error).stack)).not.toContain(secret);
    expect(String((error as { cause?: unknown }).cause ?? '')).not.toContain(secret);
  });

  it('re-reads the token on every request', async () => {
    let n = 0;
    const seen: string[] = [];
    const client = managementClient({
      baseUrl: 'http://z',
      token: () => `t${(n += 1)}`,
      fetch: async (_u, init) => {
        seen.push(init.headers['authorization'] ?? '');
        return { ok: true, status: 200, json: async () => ({ id: 'x' }) };
      },
    });
    await client.createOrg('a');
    await client.createOrg('b');
    expect(seen).toEqual(['Bearer t1', 'Bearer t2']);
  });
});

const STALL_LIMIT_MS = 25;
const STALL_TOKEN = 'T0KEN-STALL';

type Answer = Awaited<ReturnType<FetchLike>>;

/** Built like real fetch: settles only by rejecting with the signal's reason
 * when the signal fires. Without a signal it never settles at all. */
const stalledFetch: FetchLike = (_url, init) =>
  new Promise<Answer>((_resolve, reject) => {
    const signal: AbortSignal | undefined = init.signal;
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

/** Answers at once, then stalls while the body is read, as a connection that
 * dies mid-answer does. */
const stalledBodyFetch: FetchLike = async (_url, init) => ({
  ok: true,
  status: 200,
  json: () =>
    new Promise<unknown>((_resolve, reject) => {
      const signal: AbortSignal | undefined = init.signal;
      signal?.addEventListener('abort', () => reject(signal.reason));
    }),
});

function clientWith(fetch: FetchLike, timeoutMs?: number) {
  return managementClient({
    baseUrl: 'http://zitadel.test',
    token: () => STALL_TOKEN,
    fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

async function failureOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error('the call was expected to fail');
    },
    (error: unknown) => error
  );
}

function expectOnlyPathAndLimit(error: unknown, path: string): void {
  expect(error).toBeInstanceOf(ZitadelTimeoutError);
  const timeout = error as ZitadelTimeoutError;
  expect(timeout.name).toBe('ZitadelTimeoutError');
  expect(timeout.path).toBe(path);
  expect(timeout.timeoutMs).toBe(STALL_LIMIT_MS);
  expect(timeout.message).toBe(`Zitadel did not answer ${path} within ${STALL_LIMIT_MS} ms`);
  expect(timeout.message).not.toContain(STALL_TOKEN);
  expect(timeout.message).not.toContain('Bearer');
}

describe('managementClient request bounds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives every request its own AbortSignal that has not fired, within the time limit', async () => {
    const seen: AbortSignal[] = [];
    const client = clientWith(async (_url, init) => {
      expect(init.signal.aborted).toBe(false);
      seen.push(init.signal);
      return { ok: true, status: 200, json: async () => ({}) };
    });
    await client.findOrg('x');
    await client.createRole('o', 'p', 'tenant-admin', 'TENANT ADMINISTRATOR');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[1]).toBeInstanceOf(AbortSignal);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('raises a timeout error naming only the path and the limit when a stalled fetch passes the time limit', async () => {
    const error = await failureOf(clientWith(stalledFetch, STALL_LIMIT_MS).createOrg('x'));
    expectOnlyPathAndLimit(error, '/management/v1/orgs');
  });

  it('raises a timeout error through a public method when a stalled fetch passes the time limit', async () => {
    const error = await failureOf(clientWith(stalledFetch, STALL_LIMIT_MS).findOrg('x'));
    expectOnlyPathAndLimit(error, '/admin/v1/orgs/_search');
  });

  it('raises a timeout error when a stalled answer body passes the time limit', async () => {
    const error = await failureOf(clientWith(stalledBodyFetch, STALL_LIMIT_MS).createOrg('x'));
    expectOnlyPathAndLimit(error, '/management/v1/orgs');
  });

  it('passes a plain connection error through unchanged', async () => {
    const refused = new Error('connection refused');
    const error = await failureOf(
      clientWith(async () => {
        throw refused;
      }, STALL_LIMIT_MS).createOrg('x')
    );
    expect(error).toBe(refused);
    expect(error).not.toBeInstanceOf(ZitadelTimeoutError);
  });

  it('passes a plain answer body error through unchanged while the limit has not fired', async () => {
    const broken = new Error('body unreadable');
    const error = await failureOf(
      clientWith(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw broken;
        },
      })).createOrg('x')
    );
    expect(error).toBe(broken);
  });

  it('still raises the API error for a non-2xx answer', async () => {
    const error = await failureOf(
      clientWith(async () => ({ ok: false, status: 503, json: async () => ({}) })).createOrg('x')
    );
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect((error as ZitadelApiError).status).toBe(503);
  });

  it('uses the default time limit of 30000 ms when no limit is given', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await harness(() => ({ body: {} })).client.findOrg('x');
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30000);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2147483648, 4294967296])(
    'falls back to the default time limit for the unusable limit %s',
    async (unusable) => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const aborted: boolean[] = [];
      const client = clientWith(async (_url, init) => {
        aborted.push(init.signal.aborted);
        return { ok: true, status: 200, json: async () => ({}) };
      }, unusable);
      await client.findOrg('x');
      expect(aborted).toEqual([false]);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30000);
    }
  );

  it.each([1, 2147483647])(
    'accepts the time limit %s at the end of the allowed range',
    async (limit) => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      await clientWith(
        async () => ({ ok: true, status: 200, json: async () => ({}) }),
        limit
      ).findOrg('x');
      expect(timeout).toHaveBeenCalledExactlyOnceWith(limit);
    }
  );
});
