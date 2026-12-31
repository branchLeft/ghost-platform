import { describe, expect, it } from 'vitest';
import {
  LoginAlreadyInitialisedError,
  managementClient,
  USER_PAGE_SIZE,
  ZitadelApiError,
  ZitadelShapeError,
} from '../src/management.js';
import type { FetchLike } from '../src/management.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function harness(answer: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const text = typeof init.body === 'string' ? init.body : 'null';
    const call = {
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(text) as Record<string, unknown>,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { client: managementClient({ baseUrl: 'http://z.test', token: () => 'T', fetch }), calls };
}

/** A user list that honours `offset` and `limit` as Zitadel does, in the order asked. */
function userList(total: number, options: { ignoreOffset?: boolean; cap?: number } = {}) {
  const ids = Array.from({ length: total }, (_, i) => `u${String(i).padStart(5, '0')}`);
  return (call: Call) => {
    const query = call.body['query'] as { offset: string; limit: number };
    const offset = options.ignoreOffset ? 0 : Number(query.offset);
    const limit = Math.min(query.limit, options.cap ?? query.limit);
    return {
      body: {
        details: { totalResult: String(total) },
        result: ids.slice(offset, offset + limit).map((id) => ({ id })),
      },
    };
  };
}

describe('listHumanUserIds', () => {
  it.each([0, 1, USER_PAGE_SIZE - 1, USER_PAGE_SIZE, USER_PAGE_SIZE + 1, 250, 1000])(
    'returns every one of %s users, once',
    async (total) => {
      const { client } = harness(userList(total));
      const ids = await client.listHumanUserIds('prospects');
      expect(ids).toHaveLength(total);
      expect(new Set(ids).size).toBe(total);
      expect(ids[total - 1]).toBe(
        total === 0 ? undefined : `u${String(total - 1).padStart(5, '0')}`
      );
    }
  );

  it('keeps reading when the server gives fewer than it was asked for, until the total is read', async () => {
    const { client } = harness(userList(130, { cap: 40 }));
    expect(await client.listHumanUserIds('prospects')).toHaveLength(130);
  });

  it('asks oldest first, humans only, in the organisation named', async () => {
    const { client, calls } = harness(userList(3));
    await client.listHumanUserIds('prospects');
    expect(calls[0]?.url).toBe('http://z.test/management/v1/users/_search');
    expect(calls[0]?.headers['x-zitadel-orgid']).toBe('prospects');
    expect(calls[0]?.body).toEqual({
      query: {
        offset: '0',
        limit: USER_PAGE_SIZE,
        asc: true,
        sortingColumn: 'USER_FIELD_NAME_CREATION_DATE',
      },
      queries: [{ typeQuery: { type: 'TYPE_HUMAN' } }],
    });
  });

  it('asks for each page after the one before it', async () => {
    const { client, calls } = harness(userList(250));
    await client.listHumanUserIds('prospects');
    expect(calls.map((c) => (c.body['query'] as { offset: string }).offset)).toEqual([
      '0',
      '100',
      '200',
    ]);
  });

  it('refuses a server that ignores the offset rather than looping on the first page', async () => {
    const { client } = harness(userList(250, { ignoreOffset: true }));
    await expect(client.listHumanUserIds('prospects')).rejects.toBeInstanceOf(ZitadelShapeError);
  });

  it('carries only the status and path when the service refuses', async () => {
    const { client } = harness(() => ({ status: 500, body: { message: 'visitor@leak.test' } }));
    const error = await client.listHumanUserIds('p').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect(String((error as Error).message)).not.toContain('leak.test');
  });
});

describe('sendInvite refused', () => {
  const refusal = {
    code: 9,
    message: 'visitor@leak.test is already initialised (COMMAND-EF34g)',
    details: [{ id: 'COMMAND-EF34g' }],
  };
  const sent = async (status: number, body: unknown): Promise<unknown> => {
    const { client } = harness(() => ({ status, body }));
    return client.sendInvite('u1').catch((error: unknown) => error);
  };

  it('names a login that already has a password, and keeps nothing from the answer', async () => {
    const error = await sent(400, refusal);
    expect(error).toBeInstanceOf(LoginAlreadyInitialisedError);
    expect((error as Error).message).not.toContain('leak.test');
  });

  it.each([
    [400, { code: 3, message: 'invalid url template (DOMAIN-oGh5e)' }],
    [400, null],
    [500, refusal],
    [403, refusal],
  ])('stays a plain failure for a %s answer %j', async (status, body) => {
    const error = await sent(status, body);
    expect(error).toBeInstanceOf(ZitadelApiError);
    expect(error).not.toBeInstanceOf(LoginAlreadyInitialisedError);
  });
});

describe('getPerson', () => {
  const entry = {
    id: 'u1',
    state: 'USER_STATE_ACTIVE',
    human: {
      profile: { firstName: 'Vee', lastName: 'Sitor' },
      email: { email: 'v@x.test', isEmailVerified: true },
    },
  };

  it('reads the address, its verified flag and the name, asking by id in the organisation', async () => {
    const { client, calls } = harness(() => ({ body: { result: [entry] } }));
    expect(await client.getPerson('prospects', 'u1')).toEqual({
      isHuman: true,
      state: 'USER_STATE_ACTIVE',
      email: 'v@x.test',
      emailVerified: true,
      givenName: 'Vee',
      familyName: 'Sitor',
    });
    expect(calls[0]?.body).toEqual({ queries: [{ inUserIdsQuery: { userIds: ['u1'] } }] });
    expect(calls[0]?.headers['x-zitadel-orgid']).toBe('prospects');
  });

  it('does not trust the filter: another user is no match', async () => {
    const { client } = harness(() => ({ body: { result: [{ ...entry, id: 'u2' }] } }));
    expect(await client.getPerson('prospects', 'u1')).toBeNull();
  });

  it('treats an address that is not marked verified as unverified', async () => {
    const { client } = harness(() => ({
      body: { result: [{ ...entry, human: { email: { email: 'v@x.test' } } }] },
    }));
    expect(await client.getPerson('p', 'u1')).toMatchObject({ emailVerified: false });
  });

  it('says a machine user is not human', async () => {
    const { client } = harness(() => ({
      body: { result: [{ id: 'u1', state: 'USER_STATE_ACTIVE' }] },
    }));
    expect(await client.getPerson('p', 'u1')).toMatchObject({ isHuman: false, email: null });
  });
});

describe('metadata', () => {
  it('reads a value back from the encoded form, by exact key', async () => {
    const { client, calls } = harness(() => ({
      body: {
        result: [
          { key: 'other', value: Buffer.from('no').toString('base64') },
          { key: 'attach-site', value: Buffer.from('bluebell').toString('base64') },
        ],
      },
    }));
    expect(await client.getUserMetadata('o', 'u1', 'attach-site')).toBe('bluebell');
    expect(calls[0]?.url).toBe('http://z.test/management/v1/users/u1/metadata/_search');
    expect(calls[0]?.headers['x-zitadel-orgid']).toBe('o');
  });

  it('answers null when there is none', async () => {
    expect(await harness(() => ({ body: {} })).client.getUserMetadata('o', 'u1', 'k')).toBeNull();
  });

  it('writes the value encoded', async () => {
    const { client, calls } = harness(() => ({ body: {} }));
    await client.setUserMetadata('o', 'u1', 'attach-site', 'bluebell');
    expect(calls[0]?.url).toBe('http://z.test/management/v1/users/u1/metadata/attach-site');
    expect(calls[0]?.body).toEqual({ value: Buffer.from('bluebell').toString('base64') });
  });
});

describe('the new login', () => {
  it('is made in the organisation with a verified address and no password', async () => {
    const { client, calls } = harness(() => ({ body: { userId: 'new1' } }));
    expect(
      await client.createInvitableUser('org1', {
        username: 'bluebell-admin',
        email: 'v@x.test',
        givenName: 'Vee',
        familyName: 'Sitor',
      })
    ).toEqual({ id: 'new1' });
    expect(calls[0]?.url).toBe('http://z.test/v2/users/human');
    expect(calls[0]?.body).toEqual({
      organization: { orgId: 'org1' },
      username: 'bluebell-admin',
      profile: { givenName: 'Vee', familyName: 'Sitor' },
      email: { email: 'v@x.test', isVerified: true },
    });
    expect(JSON.stringify(calls[0]?.body)).not.toContain('password');
  });

  it('is invited with the default page, or with the link given', async () => {
    const { client, calls } = harness(() => ({ body: {} }));
    await client.sendInvite('u1');
    await client.sendInvite('u1', 'https://id.test/v?code={{.Code}}&userId={{.UserID}}');
    expect(calls[0]?.url).toBe('http://z.test/v2/users/u1/invite_code');
    expect(calls[0]?.body).toEqual({ sendCode: {} });
    expect(calls[1]?.body).toEqual({
      sendCode: { urlTemplate: 'https://id.test/v?code={{.Code}}&userId={{.UserID}}' },
    });
  });

  it('finds its grant by user and project, and ignores any other the server returns', async () => {
    const { client, calls } = harness(() => ({
      body: {
        result: [
          { id: 'g0', userId: 'u2', projectId: 'p1', roleKeys: ['owner'] },
          {
            id: 'g1',
            userId: 'u1',
            projectId: 'p1',
            projectGrantId: 'pg1',
            roleKeys: ['tenant-admin'],
            email: 'v@x.test',
          },
        ],
      },
    }));
    expect(await client.findUserGrant('o', 'u1', 'p1')).toEqual({
      id: 'g1',
      projectGrantId: 'pg1',
      roleKeys: ['tenant-admin'],
    });
    expect(calls[0]?.body).toEqual({
      queries: [{ userIdQuery: { userId: 'u1' } }, { projectIdQuery: { projectId: 'p1' } }],
    });
  });

  it('creates a grant on the project grant the organisation holds', async () => {
    const { client, calls } = harness(() => ({ body: {} }));
    await client.createUserGrant('o', 'u1', 'p1', 'pg1', ['tenant-admin']);
    expect(calls[0]?.url).toBe('http://z.test/management/v1/users/u1/grants');
    expect(calls[0]?.headers['x-zitadel-orgid']).toBe('o');
    expect(calls[0]?.body).toEqual({
      projectId: 'p1',
      projectGrantId: 'pg1',
      roleKeys: ['tenant-admin'],
    });
  });

  it('returns the project grant id it made', async () => {
    const { client } = harness(() => ({ body: { grantId: 'pg9' } }));
    expect(await client.createGrant('o', 'p', 'o3', ['tenant-admin'])).toEqual({ id: 'pg9' });
  });
});

describe('findUser', () => {
  // Zitadel's management _search names the verified flag isEmailVerified (as getPerson reads it).
  const search = (email: Record<string, unknown>) => () => ({
    body: {
      result: [
        {
          id: 'u1',
          userName: 'owner@x.test',
          state: 'USER_STATE_ACTIVE',
          human: { profile: { firstName: 'O', lastName: 'W' }, email },
        },
      ],
    },
  });

  it('reads a verified address from isEmailVerified, as Zitadel returns it', async () => {
    const { client } = harness(search({ email: 'owner@x.test', isEmailVerified: true }));
    const user = await client.findUser('org1', 'owner@x.test');
    expect(user?.emailVerified).toBe(true);
  });

  it('reports an unverified address as unverified', async () => {
    const { client } = harness(search({ email: 'owner@x.test', isEmailVerified: false }));
    const user = await client.findUser('org1', 'owner@x.test');
    expect(user?.emailVerified).toBe(false);
  });
});
