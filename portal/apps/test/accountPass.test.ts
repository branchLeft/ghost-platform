import type { WaitingAccountRequest } from 'ghost-platform-portal-data/account-maker';
import type { Account, AccountsClient } from 'ghost-platform-identity/dist/index.js';
import { describe, expect, it } from 'vitest';
import {
  GIVE_UP_AFTER_MS,
  LINK_EVERY_MS,
  REQUESTS_PER_PASS,
  UNFINISHED_KEPT_MS,
  runAccountPass,
} from '../src/accounts/pass.js';

const NOW = Date.parse('2026-01-10T12:00:00Z');
const ADDRESS = 'stranger@example.test';

const request = (agoMs = 0, address = ADDRESS): WaitingAccountRequest => ({
  address,
  givenName: 'GIVEN',
  familyName: 'FAMILY',
  requestedAt: new Date(NOW - agoMs),
});
const account = (agoMs: number, id = 'u1'): Account => ({
  id,
  createdAt: new Date(NOW - agoMs),
  confirmed: false,
});

/** A pass over `waiting`, with what the log-in service was asked to do, in order. */
async function pass(waiting: WaitingAccountRequest[], service: Partial<AccountsClient> = {}) {
  const did: string[] = [];
  const deleted: string[] = [];
  const lines: string[] = [];
  const kept: string[] = [];
  let limit = 0;
  const accounts: AccountsClient = {
    find: () => Promise.resolve(null),
    unconfirmedBefore: () => Promise.resolve([]),
    make: () => Promise.resolve(true),
    removeUnfinished: () => Promise.resolve(true),
    ...service,
  };
  const counts = await runAccountPass({
    requests: {
      waiting: (asked) => {
        limit = asked;
        return Promise.resolve(waiting);
      },
      remove: (address) => {
        deleted.push(address);
        return Promise.resolve();
      },
    },
    accounts: {
      ...accounts,
      make: async (person, keepLink) => {
        did.push(`make ${person.address}`);
        await keepLink?.('LINK');
        return accounts.make(person, keepLink);
      },
      removeUnfinished: (one) => {
        did.push(`remove ${one.id}`);
        return accounts.removeUnfinished(one);
      },
    },
    keepTestLink: (address, link) => {
      kept.push(`${address} ${link}`);
      return Promise.resolve();
    },
    nowMs: () => NOW,
    log: (line) => lines.push(line),
  });
  return { counts, did, deleted, lines, limit, kept };
}

const down = () => Promise.reject(new Error(`no answer about ${ADDRESS}`));

describe('a request for an account', () => {
  it('makes the account, then deletes the request', async () => {
    const { counts, did, deleted, limit } = await pass([request()]);
    expect(did).toEqual([`make ${ADDRESS}`]);
    expect(deleted).toEqual([ADDRESS]);
    expect(counts).toMatchObject({ made: 1, failed: 0 });
    expect(limit).toBe(REQUESTS_PER_PASS);
  });

  it('sends nothing to someone who can already sign in, and deletes the request', async () => {
    const { counts, did, deleted } = await pass([request()], {
      find: () => Promise.resolve(account(LINK_EVERY_MS)),
      removeUnfinished: () => Promise.resolve(false),
    });
    expect(did).toEqual(['remove u1']);
    expect(deleted).toEqual([ADDRESS]);
    expect(counts.known).toBe(1);
  });

  it('makes an account nobody finished afresh, so its old link stops working', async () => {
    const { counts, did } = await pass([request()], {
      find: () => Promise.resolve(account(LINK_EVERY_MS)),
    });
    expect(did).toEqual(['remove u1', `make ${ADDRESS}`]);
    expect(counts.made).toBe(1);
  });

  it('sends one address no second link in ten minutes, and deletes the request', async () => {
    const { counts, did, deleted } = await pass([request()], {
      find: () => Promise.resolve(account(LINK_EVERY_MS - 1)),
    });
    expect(did).toEqual([]);
    expect(deleted).toEqual([ADDRESS]);
    expect(counts.recent).toBe(1);
  });

  it('keeps a request whose own account was made and whose link may not have gone out', async () => {
    const { counts, did, deleted } = await pass([request(LINK_EVERY_MS)], {
      find: () => Promise.resolve(account(LINK_EVERY_MS - 1)),
    });
    expect(did).toEqual([]);
    expect(deleted).toEqual([]);
    expect(counts.later).toBe(1);
  });

  it('deletes a request the service will never take', async () => {
    const make = () => Promise.resolve(false);
    const { counts, deleted } = await pass([request()], { make });
    expect(deleted).toEqual([ADDRESS]);
    expect(counts.refused).toBe(1);
  });
});

describe('a request for a test address', () => {
  it('has its link kept, and a real one never has', async () => {
    const test = 'run-1@journey.invalid';
    const real = ["o'brien@example.test", 'someone@invalid.example.test'];
    const { counts, kept, lines } = await pass([test, ...real].map((one) => request(0, one)));
    expect(kept).toEqual([`${test} LINK`]);
    expect(counts.made).toBe(3);
    expect(lines.join()).not.toMatch(/LINK|run-1/);
  });

  it('is deleted, with no account made, when no link could be kept for it', async () => {
    const odd = "o'run@journey.invalid";
    const { counts, did, deleted } = await pass([request(0, odd)]);
    expect(did).toEqual([]);
    expect(deleted).toEqual([odd]);
    expect(counts.refused).toBe(1);
  });
});

describe('a request that fails', () => {
  it('waits for the next pass, and the ones after it are still handled', async () => {
    const other = 'other@example.test';
    const { counts, deleted } = await pass([request(1), request(0, other)], {
      make: ({ address }) => (address === ADDRESS ? down() : Promise.resolve(true)),
    });
    expect(deleted).toEqual([other]);
    expect(counts).toMatchObject({ made: 1, failed: 1, expired: 0 });
  });

  it('is deleted once it has failed for a day', async () => {
    const { counts, deleted } = await pass([request(GIVE_UP_AFTER_MS)], { make: down });
    expect(deleted).toEqual([ADDRESS]);
    expect(counts).toMatchObject({ failed: 1, expired: 1 });
  });

  it('writes no address, name or id to the log', async () => {
    const { lines } = await pass([request()], { make: down, unconfirmedBefore: down });
    expect(lines).toHaveLength(3);
    expect(lines.join()).not.toMatch(/stranger|GIVEN|FAMILY|u1/);
  });
});

describe('the accounts nobody finished', () => {
  it('are removed after seven days, and one that fails does not stop the rest', async () => {
    let before = 0;
    const { counts, did } = await pass([], {
      unconfirmedBefore: (time) => {
        before = time.getTime();
        return Promise.resolve(['a', 'b', 'c'].map((id) => account(UNFINISHED_KEPT_MS, id)));
      },
      removeUnfinished: ({ id }) => (id === 'a' ? down() : Promise.resolve(id === 'b')),
    });
    expect(before).toBe(NOW - UNFINISHED_KEPT_MS);
    expect(did).toEqual(['remove a', 'remove b', 'remove c']);
    expect(counts).toMatchObject({ removed: 1, failed: 1 });
  });
});
