import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFixture, type Fixture } from './helpers.js';
import { OwnerDb } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';

/**
 * A sign-up with no trial has nothing else that says who the new site's owner is, so the address it
 * was made with is kept: read by the owner role alone, and gone when the sign-up is.
 */
let fx: Fixture;
let prospects: ProspectDb;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  prospects = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
});
afterAll(async () => {
  await fx.close();
});

async function tenantNamed(name: string): Promise<string> {
  const found = await fx.admin.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  return found.rows[0]?.tenant_id ?? '';
}
const words = { publicationName: 'Fictional Paper', tagline: undefined };

describe("a sign-up's address", () => {
  it('is kept lower-case, once, and read back by the owner', async () => {
    await prospects.signUp('subject-address-1', 'address-one', words, 'Person@Example.test');
    await prospects.signUp('subject-address-1', 'address-one', words, 'other@example.test');
    expect(await owner.signupAddressOf(await tenantNamed('address-one'))).toBe(
      'person@example.test'
    );
  });

  it('is added by a repeat to a sign-up that was made without it', async () => {
    await prospects.signUp('subject-address-2', 'address-two', words);
    const tenantId = await tenantNamed('address-two');
    expect(await owner.signupAddressOf(tenantId)).toBeUndefined();
    await prospects.signUp('subject-address-2', 'address-two', words, 'late@example.test');
    expect(await owner.signupAddressOf(tenantId)).toBe('late@example.test');
  });

  it('cannot be read or written by the front door itself', async () => {
    for (const statement of [
      'SELECT * FROM portal.signup_address',
      "INSERT INTO portal.signup_address VALUES (gen_random_uuid(), 'a@example.test')",
    ]) {
      await expect(fx.prospect.query(statement)).rejects.toThrow(/permission denied/);
    }
  });

  it('goes when the lapsed sign-up is freed', async () => {
    await prospects.signUp('subject-address-3', 'address-three', words, 'gone@example.test');
    const tenantId = await tenantNamed('address-three');
    await fx.admin.query(
      "UPDATE portal.tenant_register SET created_at = now() - interval '31 days' WHERE tenant_id = $1",
      [tenantId]
    );
    await owner.expireSignups([]);
    expect(await tenantNamed('address-three')).toBe('');
    const left = await fx.admin.query('SELECT 1 FROM portal.signup_address WHERE tenant_id = $1', [
      tenantId,
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('goes when the tenant erasure is recorded as key-destroyed', async () => {
    await prospects.signUp('subject-address-4', 'address-four', words, 'erased@example.test');
    const tenantId = await tenantNamed('address-four');
    await fx.admin.query('INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)', [
      tenantId,
    ]);
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
    expect(await owner.signupAddressOf(tenantId)).toBeUndefined();
    const left = await fx.admin.query('SELECT 1 FROM portal.signup_address WHERE tenant_id = $1', [
      tenantId,
    ]);
    expect(left.rowCount).toBe(0);
  });
});
