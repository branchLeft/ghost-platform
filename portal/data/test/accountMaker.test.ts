import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AccountMakerDb } from '../src/accountMaker/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { accountRequest } from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// What the program that makes accounts does with the requests. What its role may do is in
// accountMakerRole.test.ts.

let fx: Fixture;
let maker: AccountMakerDb;

beforeAll(async () => {
  fx = await createFixture();
  maker = new AccountMakerDb(fx.accountMaker);
}, 60000);

afterAll(async () => {
  await fx.close();
});

it('reads the requests oldest first, up to the limit, and deletes the one named', async () => {
  const row = (name: string, minutes: number) => ({
    address: `${name}-${randomUUID()}@example.test`,
    givenName: 'GIVEN',
    familyName: 'FAMILY',
    requestedAt: new Date(Date.UTC(2026, 0, 1, 0, minutes)),
  });
  const [third, first, second] = [row('a', 3), row('b', 1), row('c', 2)];
  await fx.adminDb.insert(accountRequest).values([third, first, second]);

  expect(await maker.waiting(2)).toEqual([first, second]);
  await maker.remove(first.address);
  expect(await maker.waiting(10)).toEqual([second, third]);

  // Deleted, not marked: the same address can ask again.
  const { requestedAt: _, ...again } = first;
  await new ProspectDb(fx.prospect).requestAccount(again);
  expect((await maker.waiting(10)).map((r) => r.address)).toContain(first.address);
});
