import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidAccountRequestError,
  ProspectDb,
  parseAccountRequest,
  type NewAccountRequest,
} from '../src/prospect/index.js';
import { accountRequest } from '../src/schema.js';
import { refusal } from './demoHelpers.js';
import { createFixture, type Fixture } from './helpers.js';

// A stranger's request for an account. The control case: the front door's role may add
// a request and can neither read one back nor change it.

let fx: Fixture;
let prospect: ProspectDb;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
}, 60000);

afterAll(async () => {
  await fx.close();
});

const PERMISSION_DENIED = '42501';
const CHECK_VIOLATION = '23514';

const asked = (change: Partial<NewAccountRequest> = {}): NewAccountRequest => ({
  address: `stranger-${randomUUID()}@example.test`,
  givenName: 'GIVEN',
  familyName: 'FAMILY',
  ...change,
});

const stored = (address: string) =>
  fx.adminDb.select().from(accountRequest).where(eq(accountRequest.address, address));

describe('reading a request for an account', () => {
  it('folds the address to lower case and takes the space from around each answer', () => {
    expect(
      parseAccountRequest({
        address: ' Someone@Example.Test ',
        givenName: ' Ada ',
        familyName: ' de la Cruz ',
      })
    ).toEqual({ address: 'someone@example.test', givenName: 'Ada', familyName: 'de la Cruz' });
  });

  it.each([
    ['address', undefined],
    ['address', 'no-at-sign'],
    ['address', 'two@at@example.test'],
    ['address', 'one@example.test, two@example.test'],
    ['address', 'line\nbreak@example.test'],
    ['address', `${'a'.repeat(250)}@example.test`],
    ['givenName', undefined],
    ['givenName', '  '],
    ['givenName', 'a\nb'],
    ['familyName', undefined],
    ['familyName', 'a'.repeat(101)],
  ] as const)('refuses %s when it is %j, and does not repeat the value', (field, value) => {
    const input = { address: 'a@example.test', givenName: 'GIVEN', familyName: 'FAMILY' };
    let error: unknown;
    try {
      parseAccountRequest({ ...input, [field]: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidAccountRequestError);
    expect((error as InvalidAccountRequestError).field).toBe(field);
    expect((error as Error).message).toBe(`account request: ${field} is missing or malformed`);
  });
});

describe('storing a request for an account', () => {
  it('keeps what was asked and the time of the database', async () => {
    const row = asked();
    await prospect.requestAccount(row);
    expect(await stored(row.address)).toEqual([{ ...row, requestedAt: expect.any(Date) as Date }]);
  });

  it('keeps the first request when the same address asks again', async () => {
    const row = asked();
    await prospect.requestAccount(row);
    await prospect.requestAccount({ ...row, givenName: 'ANOTHER' });
    expect(await stored(row.address)).toMatchObject([{ givenName: 'GIVEN' }]);
  });

  it('stores nothing when there is nothing to store', async () => {
    const before = await fx.adminDb.$count(accountRequest);
    await prospect.requestAccount(undefined);
    expect(await fx.adminDb.$count(accountRequest)).toBe(before);
  });

  it('goes to the database even with nothing to store, so a failure there answers both alike', async () => {
    // A login that may not take the front door's role: the visit itself is refused.
    const wrongLogin = new ProspectDb(fx.tenant);
    for (const row of [asked(), undefined]) {
      expect((await refusal(wrongLogin.requestAccount(row)))?.code).toBe(PERMISSION_DENIED);
    }
  });

  it('gives the front door no read, update or delete', async () => {
    const { address } = asked();
    const own = eq(accountRequest.address, address);
    const tries = [
      refusal(prospect.run((tx) => tx.select().from(accountRequest))),
      refusal(
        prospect.run((tx) => tx.update(accountRequest).set({ givenName: 'ANOTHER' }).where(own))
      ),
      refusal(prospect.run((tx) => tx.delete(accountRequest).where(own))),
    ];
    for (const refused of await Promise.all(tries)) expect(refused?.code).toBe(PERMISSION_DENIED);
  });

  it.each([
    ['account_request_address_shape', { address: 'UPPER@example.test' }],
    ['account_request_given_name_length', { givenName: '' }],
    ['account_request_family_name_length', { familyName: 'a'.repeat(101) }],
  ])('has the table refuse %s by itself', async (constraint, change) => {
    const refused = await refusal(prospect.requestAccount(asked(change)));
    expect(refused).toMatchObject({ code: CHECK_VIOLATION, constraint });
  });
});
