import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/management.js';
import { managementClient, ZitadelShapeError } from '../src/management.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A client whose every answer is `body`, and which keeps each request it was sent. */
function harness(body: unknown = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(init.body ?? 'null') as unknown,
    });
    return { ok: true, status: 200, json: async () => body };
  };
  const client = managementClient({ baseUrl: 'http://zitadel.test', token: () => 'T0KEN', fetch });
  return { client, calls };
}

const BASE = 'http://zitadel.test';

describe('the program user and its role', () => {
  it('makes a machine user with a bearer token type in the organisation, and returns its id', async () => {
    const { client, calls } = harness({ userId: 'u-1' });
    expect(
      await client.createMachineUser('org-1', 'account-maker', 'account maker', 'managed')
    ).toEqual({
      id: 'u-1',
    });
    expect(calls[0]).toMatchObject({
      url: `${BASE}/management/v1/users/machine`,
      method: 'POST',
      headers: { 'x-zitadel-orgid': 'org-1' },
      body: {
        userName: 'account-maker',
        name: 'account maker',
        description: 'managed',
        accessTokenType: 'ACCESS_TOKEN_TYPE_BEARER',
      },
    });
  });

  it('refuses a machine user answer with no id', async () => {
    const { client } = harness({});
    await expect(client.createMachineUser('org-1', 'a', 'b', 'c')).rejects.toThrow(
      ZitadelShapeError
    );
  });

  it('finds the member record of the user, or none', async () => {
    const { client, calls } = harness({
      result: [
        { userId: 'other', roles: ['ORG_OWNER'] },
        { userId: 'u-1', roles: ['ORG_USER_MANAGER'] },
      ],
    });
    expect(await client.findMember('org-1', 'u-1')).toEqual({
      userId: 'u-1',
      roles: ['ORG_USER_MANAGER'],
    });
    expect(calls[0]).toMatchObject({
      url: `${BASE}/management/v1/orgs/me/members/_search`,
      method: 'POST',
      headers: { 'x-zitadel-orgid': 'org-1' },
    });
    const none = harness({ result: [{ userId: 'other', roles: [] }] });
    expect(await none.client.findMember('org-1', 'u-1')).toBeNull();
  });

  it('refuses two member records for one user', async () => {
    const { client } = harness({
      result: [
        { userId: 'u-1', roles: [] },
        { userId: 'u-1', roles: [] },
      ],
    });
    await expect(client.findMember('org-1', 'u-1')).rejects.toThrow(ZitadelShapeError);
  });

  it('adds a member with the roles given', async () => {
    const { client, calls } = harness({});
    await client.addMember('org-1', 'u-1', ['ORG_USER_MANAGER']);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/management/v1/orgs/me/members`,
      method: 'POST',
      headers: { 'x-zitadel-orgid': 'org-1' },
      body: { userId: 'u-1', roles: ['ORG_USER_MANAGER'] },
    });
  });
});

describe('the personal access tokens of the user', () => {
  it('lists the id and expiry of each token, and never a value', async () => {
    const { client, calls } = harness({
      result: [{ id: 'pat-1', expirationDate: '2030-01-01T00:00:00Z', token: 'hidden' }],
    });
    expect(await client.listPats('org-1', 'u-1')).toEqual([
      { id: 'pat-1', expirationDate: '2030-01-01T00:00:00Z' },
    ]);
    expect(calls[0]?.url).toBe(`${BASE}/management/v1/users/u-1/pats/_search`);
  });

  it('refuses a token listed with no expiry', async () => {
    const { client } = harness({ result: [{ id: 'pat-1' }] });
    await expect(client.listPats('org-1', 'u-1')).rejects.toThrow(ZitadelShapeError);
  });

  it('makes a token and returns its id and value', async () => {
    const { client, calls } = harness({ tokenId: 'pat-1', token: 'VALUE' });
    expect(await client.createPat('org-1', 'u-1', '2030-01-01T00:00:00Z')).toEqual({
      tokenId: 'pat-1',
      token: 'VALUE',
    });
    expect(calls[0]).toMatchObject({
      url: `${BASE}/management/v1/users/u-1/pats`,
      method: 'POST',
      body: { expirationDate: '2030-01-01T00:00:00Z' },
    });
  });

  it('refuses a made token with no value, naming the path and not the answer', async () => {
    const { client } = harness({ tokenId: 'pat-1' });
    const error = await client
      .createPat('org-1', 'u-1', '2030-01-01T00:00:00Z')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ZitadelShapeError);
    expect(String(error)).not.toContain('pat-1');
  });

  it('removes one token by its id, in the organisation', async () => {
    const { client, calls } = harness({});
    await client.deletePat('org-1', 'u-1', 'pat-1');
    expect(calls[0]).toMatchObject({
      url: `${BASE}/management/v1/users/u-1/pats/pat-1`,
      method: 'DELETE',
      headers: { 'x-zitadel-orgid': 'org-1' },
    });
  });
});

describe('the invitation code settings', () => {
  it('reads each field, with an absent one as its proto default', async () => {
    const { client, calls } = harness({
      secretGenerator: { length: 6, expiry: '259200s', includeUpperLetters: true },
    });
    expect(await client.getInviteCodeGenerator()).toEqual({
      length: 6,
      expiry: '259200s',
      includeLowerLetters: false,
      includeUpperLetters: true,
      includeDigits: false,
      includeSymbols: false,
    });
    expect(calls[0]).toMatchObject({
      url: `${BASE}/admin/v1/secretgenerators/SECRET_GENERATOR_TYPE_INVITE_CODE`,
      method: 'GET',
    });
  });

  it('reads a length sent as a string, and defaults an absent length and expiry', async () => {
    const text = await harness({
      secretGenerator: { length: '12' },
    }).client.getInviteCodeGenerator();
    expect(text.length).toBe(12);
    const bare = await harness({ secretGenerator: {} }).client.getInviteCodeGenerator();
    expect(bare).toMatchObject({ length: 0, expiry: '0s' });
  });

  it('refuses an answer with no settings, or a length that is no count', async () => {
    await expect(harness({}).client.getInviteCodeGenerator()).rejects.toThrow(ZitadelShapeError);
    await expect(
      harness({ secretGenerator: { length: -1 } }).client.getInviteCodeGenerator()
    ).rejects.toThrow(ZitadelShapeError);
  });

  it('writes every field as given', async () => {
    const { client, calls } = harness({});
    const generator = {
      length: 12,
      expiry: '259200s',
      includeLowerLetters: false,
      includeUpperLetters: true,
      includeDigits: true,
      includeSymbols: false,
    };
    await client.setInviteCodeGenerator(generator);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/admin/v1/secretgenerators/SECRET_GENERATOR_TYPE_INVITE_CODE`,
      method: 'PUT',
      body: generator,
    });
  });
});
