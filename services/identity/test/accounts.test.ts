import { describe, expect, it } from 'vitest';
import { accountsClient } from '../src/accounts.js';
import { ZitadelApiError, ZitadelShapeError } from '../src/management.js';
import type { FetchLike } from '../src/management.js';

// The calls of the program that makes strangers their accounts, against a service that answers
// as Zitadel does. What the real one does with them is proved in test-local.

const ORG = 'prospects';
const PROJECT = 'project';
const ADDRESS = 'stranger@example.test';
const ID = 'u1';
const PERSON = { address: ADDRESS, givenName: 'GIVEN', familyName: 'FAMILY' };
const INVITE = `POST /v2/users/${ID}/invite_code`;
const UNFINISHED = { id: ID, createdAt: new Date(0), confirmed: false };

interface Call {
  readonly route: string;
  readonly org: string | undefined;
  readonly body: Record<string, unknown> | undefined;
}
type Answer = Record<string, unknown> | number;

const listed = (change: Record<string, unknown> = {}) => ({
  id: ID,
  userName: ADDRESS,
  details: { creationDate: '2026-01-02T03:04:05Z' },
  human: { email: { email: ADDRESS } },
  ...change,
});

const ANSWERS: Record<string, Answer> = {
  'POST /management/v1/granted_projects/_search': {
    result: [
      { projectId: 'other', grantId: 'g0', grantedRoleKeys: ['prospect'] },
      { projectId: PROJECT, grantId: 'g1', grantedRoleKeys: ['prospect'] },
    ],
  },
  'POST /v2/users/human': { userId: ID },
  [`POST /management/v1/users/${ID}/grants`]: {},
  [INVITE]: {},
  'POST /management/v1/users/_search': { details: { totalResult: '1' }, result: [listed()] },
  [`POST /management/v1/users/${ID}/metadata/_search`]: {
    result: [{ key: 'made-by-account-request', value: 'eWVz' }],
  },
  [`GET /v2/users/${ID}/authentication_methods`]: { details: {} },
  [`GET /v2/users/${ID}`]: { user: { human: { email: { email: ADDRESS } } } },
  [`DELETE /management/v1/users/${ID}`]: {},
};

/** A number answers with that status. */
function service(change: Record<string, Answer> = {}) {
  const answers = { ...ANSWERS, ...change };
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const route = `${init.method} ${url.replace('http://z.test', '')}`;
    calls.push({
      route,
      org: init.headers['x-zitadel-orgid'],
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as Call['body']),
    });
    const answer = answers[route] ?? 404;
    const status = typeof answer === 'number' ? answer : 200;
    return { ok: status === 200, status, json: async () => answer };
  };
  const client = accountsClient({
    baseUrl: 'http://z.test',
    token: () => 'T',
    fetch,
    orgId: ORG,
    projectId: PROJECT,
  });
  return { client, calls, routes: () => calls.map((call) => call.route) };
}

describe('making an account', () => {
  it('makes it unconfirmed and marked, gives it the role, and then invites', async () => {
    const { client, calls, routes } = service();
    expect(await client.make(PERSON)).toBe(true);
    expect(routes()).toEqual([
      'POST /management/v1/granted_projects/_search',
      'POST /v2/users/human',
      `POST /management/v1/users/${ID}/grants`,
      `POST /v2/users/${ID}/invite_code`,
    ]);
    expect(calls[1]?.body).toEqual({
      organization: { orgId: ORG },
      username: ADDRESS,
      profile: { givenName: 'GIVEN', familyName: 'FAMILY' },
      email: { email: ADDRESS, returnCode: {} },
      metadata: [{ key: 'made-by-account-request', value: 'eWVz' }],
    });
    expect(calls[2]).toMatchObject({
      org: ORG,
      body: { projectId: PROJECT, projectGrantId: 'g1', roleKeys: ['prospect'] },
    });
    expect(calls[3]?.body).toEqual({ sendCode: {} });
  });

  it.each([409, 400])('says no when the service answers %s, and sends nothing', async (status) => {
    const { client, routes } = service({ 'POST /v2/users/human': status });
    expect(await client.make(PERSON)).toBe(false);
    expect(routes()).toHaveLength(2);
  });

  it.each([401, 403, 500, 503])('fails when the service answers %s', async (status) => {
    const { client } = service({ 'POST /v2/users/human': status });
    await expect(client.make(PERSON)).rejects.toBeInstanceOf(ZitadelApiError);
  });

  it('sends nothing for a test address, and hands over the link the email would have had', async () => {
    const { client, calls } = service({ [INVITE]: { inviteCode: 'A B&C' } });
    const links: string[] = [];
    const keep = (link: string) => {
      links.push(link);
      return Promise.resolve();
    };
    expect(await client.make(PERSON, keep)).toBe(true);
    expect(calls.at(-1)?.body).toEqual({ returnCode: {} });
    expect(links).toHaveLength(1);
    const { origin, pathname, searchParams } = new URL(links[0]!);
    expect(origin + pathname).toBe('http://z.test/ui/login/user/invite');
    expect(Object.fromEntries(searchParams)).toEqual({
      userID: ID,
      loginname: ADDRESS,
      code: 'A B&C',
      orgID: ORG,
    });
  });

  it('fails when a test address gets no code, or its link is not kept', async () => {
    const keep = () => Promise.reject(new Error('full'));
    await expect(service().client.make(PERSON, keep)).rejects.toBeInstanceOf(ZitadelShapeError);
    const { client } = service({ [INVITE]: { inviteCode: 'CODE' } });
    await expect(client.make(PERSON, keep)).rejects.toThrow('full');
  });

  it('fails when the role or the invitation is refused, for the account is there', async () => {
    for (const step of ['management/v1/users/u1/grants', 'v2/users/u1/invite_code']) {
      const { client } = service({ [`POST /${step}`]: 400 });
      await expect(client.make(PERSON)).rejects.toBeInstanceOf(ZitadelApiError);
    }
  });

  it('makes nobody when the organisation holds no prospect role on the project', async () => {
    const grant = { projectId: PROJECT, grantId: 'g1', grantedRoleKeys: ['tenant-admin'] };
    const { client, routes } = service({
      'POST /management/v1/granted_projects/_search': { result: [grant] },
    });
    await expect(client.make(PERSON)).rejects.toBeInstanceOf(ZitadelShapeError);
    expect(routes()).not.toContain('POST /v2/users/human');
  });

  it('puts neither the address nor a name in an error', async () => {
    const { client } = service({ 'POST /v2/users/human': 500 });
    const error = await client.make(PERSON).catch((e: unknown) => e);
    expect(String(error)).not.toMatch(/stranger|GIVEN|FAMILY/);
  });
});

describe('finding an account', () => {
  it('gives when it was made and whether the address is confirmed', async () => {
    const { client, calls } = service();
    const createdAt = new Date('2026-01-02T03:04:05Z');
    expect(await client.find(ADDRESS)).toEqual({ id: ID, createdAt, confirmed: false });
    expect(calls[0]?.org).toBe(ORG);
  });

  it('takes no other name for it, whatever the service lists', async () => {
    const { client } = service();
    expect(await client.find('other@example.test')).toBeNull();
  });

  it('finds nobody for a name longer than the service has, without asking it', async () => {
    const { client, routes } = service();
    expect(await client.find(`${'a'.repeat(188)}@example.test`)).toBeNull();
    expect(routes()).toEqual([]);
    await client.find(`${'a'.repeat(187)}@example.test`);
    expect(routes()).toHaveLength(1);
  });

  it('lists only the old ones nobody confirmed', async () => {
    const at = (id: string, creationDate: string, isEmailVerified?: boolean) =>
      listed({ id, details: { creationDate }, human: { email: { isEmailVerified } } });
    const { client } = service({
      'POST /management/v1/users/_search': {
        details: { totalResult: '3' },
        result: [
          at('old', '2026-01-01T00:00:00Z'),
          at('confirmed', '2026-01-01T00:00:00Z', true),
          at('new', '2026-01-09T00:00:00Z'),
        ],
      },
    });
    const old = await client.unconfirmedBefore(new Date('2026-01-08T00:00:00Z'));
    expect(old.map(({ id }) => id)).toEqual(['old']);
  });
});

describe('removing an account nobody finished', () => {
  const REMOVE = `DELETE /management/v1/users/${ID}`;
  const METHODS = `GET /v2/users/${ID}/authentication_methods`;
  const NOW = `GET /v2/users/${ID}`;

  it('removes one this program made that nobody can sign in to', async () => {
    const { client, calls, routes } = service();
    expect(await client.removeUnfinished(UNFINISHED)).toBe(true);
    expect(routes()).toContain(REMOVE);
    expect(calls.every((call) => call.org === ORG)).toBe(true);
  });

  it('leaves one that is confirmed', async () => {
    const { client, routes } = service();
    expect(await client.removeUnfinished({ ...UNFINISHED, confirmed: true })).toBe(false);
    expect(routes()).not.toContain(REMOVE);
  });

  it('leaves one made some other way', async () => {
    const other = { result: [{ key: 'other', value: 'eWVz' }] };
    const { client, routes } = service({
      [`POST /management/v1/users/${ID}/metadata/_search`]: other,
    });
    expect(await client.removeUnfinished(UNFINISHED)).toBe(false);
    expect(routes()).not.toContain(REMOVE);
  });

  it('leaves one with a password, or whose ways to sign in the answer does not list', async () => {
    for (const authMethodTypes of [['AUTHENTICATION_METHOD_TYPE_PASSWORD'], 'unreadable']) {
      const { client, routes } = service({ [METHODS]: { details: {}, authMethodTypes } });
      expect(await client.removeUnfinished(UNFINISHED)).toBe(false);
      expect(routes()).not.toContain(REMOVE);
    }
  });

  it.each([
    ['confirmed', { email: { email: ADDRESS, isVerified: true } }],
    ['given a password', { email: { email: ADDRESS }, passwordChanged: '2026-12-01T00:00:00Z' }],
  ])('leaves one %s since it was read, and asks that last', async (_what, human) => {
    const { client, routes } = service({ [NOW]: { user: { human } } });
    expect(await client.removeUnfinished(UNFINISHED)).toBe(false);
    expect(routes().at(-1)).toBe(NOW);
  });

  it.each([METHODS, NOW])('removes nothing when %s gives no answer', async (route) => {
    for (const answer of [{}, 500]) {
      const { client, routes } = service({ [route]: answer });
      await expect(client.removeUnfinished(UNFINISHED)).rejects.toThrow();
      expect(routes()).not.toContain(REMOVE);
    }
  });
});
