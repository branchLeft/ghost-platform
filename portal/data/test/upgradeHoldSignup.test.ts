import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import { TenantDb } from '../src/tenant/session.js';
import { bindTenant } from '../src/tenant/scope.js';
import { createFixture, signUpFromTrial, type Fixture } from './helpers.js';

// A sign-up that once asked for an upgrade (migration 0040). Its hold rows name its register row, so
// the sweep of unapproved sign-ups must delete them before the row. The login's delete is refused by
// the frozen trigger's one exception, which names the sweep's own definer; the second test cuts that
// clause out of the committed text and shows the login could then delete a hold.

const MIGRATION = readFileSync(
  new URL('../drizzle/0040_demo_upgrade_hold.sql', import.meta.url),
  'utf8'
);
const FROZEN =
  /CREATE OR REPLACE FUNCTION "portal"\."demo_upgrade_hold_frozen"[\s\S]*?\n\$\$;/.exec(
    MIGRATION
  )?.[0];

let fx: Fixture;
let owner: OwnerDb;
let counter = 0;

interface Made {
  tenantId: string;
  signupKey: string;
}
const made: Made[] = [];

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

afterEach(async () => {
  // The test's own cleanup: the triggers are off for this session only, as a superuser's would be.
  const client = await fx.admin.connect();
  try {
    await client.query('SET session_replication_role = replica');
    for (const who of made.splice(0)) {
      await client.query('DELETE FROM portal.demo_upgrade_hold WHERE tenant_id = $1', [
        who.tenantId,
      ]);
      await client.query('DELETE FROM portal.tenant_erasure_request WHERE tenant_id = $1', [
        who.tenantId,
      ]);
      await client.query('DELETE FROM portal.erasure_owed WHERE signup_key = $1', [who.signupKey]);
      await client.query('DELETE FROM portal.tenant_register WHERE tenant_id = $1', [who.tenantId]);
      await client.query('DELETE FROM portal.account WHERE signup_key = $1', [who.signupKey]);
    }
  } finally {
    client.release();
  }
});

/** A sign-up made from a live trial, dated `age` ago: the customer's own sign-up, with its key kept. */
async function signedUp(age: string): Promise<string> {
  counter += 1;
  const name = `hsu${String.fromCharCode(96 + counter)}x`;
  const made1 = await signUpFromTrial(fx, counter, name);
  await fx.admin.query(
    'UPDATE portal.tenant_register SET created_at = now() - $2::interval WHERE tenant_id = $1',
    [made1.tenantId, age]
  );
  const key = await fx.admin.query(
    `SELECT a.signup_key FROM portal.account a JOIN portal.tenant_register r ON r.account_id = a.account_id
      WHERE r.tenant_id = $1`,
    [made1.tenantId]
  );
  made.push({
    tenantId: made1.tenantId,
    signupKey: (key.rows[0] as { signup_key: string }).signup_key,
  });
  return made1.tenantId;
}

async function present(tenantId: string): Promise<boolean> {
  const r = await fx.admin.query('SELECT 1 FROM portal.tenant_register WHERE tenant_id = $1', [
    tenantId,
  ]);
  return r.rows.length === 1;
}

/** The customer's login deletes `holdId`, with its own tenant bound and the sweep's setting forged, in one transaction. */
async function loginDeletesHold(tenantId: string, holdId: string): Promise<number> {
  const client = await fx.tenant.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE portal_tenant');
    await client.query("SELECT set_config('portal.tenant_id', $1, true)", [tenantId]);
    // The login names the sweep's tenant in the setting itself: only the definer check stands between it and the row.
    await client.query("SELECT set_config('portal.signup_expiry', $1, true)", [tenantId]);
    const removed = await client.query(
      'DELETE FROM portal.demo_upgrade_hold WHERE hold_event_id = $1',
      [holdId]
    );
    await client.query('ROLLBACK');
    return removed.rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

describe('a sign-up that asked for an upgrade is let go like any other', () => {
  it('a sign-up whose hold was released is expired at 30 days', async () => {
    const tenantId = await signedUp('31 days');
    const db = new TenantDb(fx.tenant);
    const hold = await db.holdForUpgrade(bindTenant(tenantId));
    await db.releaseHold(bindTenant(tenantId), hold.holdId, 'controller-not-recorded');
    const result = await owner.expireSignups([]);
    expect(result.freed).toBe(1);
    expect(await present(tenantId)).toBe(false);
  });

  it('a sign-up with an erasure request is erased, its released hold with it', async () => {
    const tenantId = await signedUp('1 day');
    const db = new TenantDb(fx.tenant);
    const hold = await db.holdForUpgrade(bindTenant(tenantId));
    await db.releaseHold(bindTenant(tenantId), hold.holdId, 'controller-not-recorded');
    await db.requestOwnErasure(bindTenant(tenantId));
    const result = await owner.expireSignups([]);
    expect(result.freed).toBe(1);
    expect(await present(tenantId)).toBe(false);
  });

  it('a sign-up with a hold still open is held back at any age, and its hold is kept', async () => {
    const tenantId = await signedUp('31 days');
    await new TenantDb(fx.tenant).holdForUpgrade(bindTenant(tenantId));
    const result = await owner.expireSignups([]);
    expect(result.heldBack).toBe(1);
    expect(await present(tenantId)).toBe(true);
    const holds = await fx.admin.query(
      'SELECT count(*)::int AS n FROM portal.demo_upgrade_hold WHERE tenant_id = $1',
      [tenantId]
    );
    expect((holds.rows[0] as { n: number }).n).toBe(1);
  });
});

describe('a login cannot delete a hold row', () => {
  it('the customer login is refused by the frozen trigger, even with DELETE granted', async () => {
    const tenantId = await signedUp('1 day');
    const hold = await new TenantDb(fx.tenant).holdForUpgrade(bindTenant(tenantId));
    await fx.admin.query('GRANT DELETE ON portal.demo_upgrade_hold TO portal_tenant');
    try {
      await expect(loginDeletesHold(tenantId, hold.holdId)).rejects.toThrow(
        /a hold is never changed or deleted/
      );
    } finally {
      await fx.admin.query('REVOKE DELETE ON portal.demo_upgrade_hold FROM portal_tenant');
    }
  });

  it('with the owner check cut out of the committed text, the login deletes the hold (the harm)', async () => {
    if (FROZEN === undefined) throw new Error('the migration holds no frozen function');
    const cut = FROZEN.replace(/\s+AND current_user = \([\s\S]*?\) THEN/, ' THEN');
    if (cut === FROZEN) throw new Error('the owner check is not in the frozen function');
    const tenantId = await signedUp('1 day');
    const hold = await new TenantDb(fx.tenant).holdForUpgrade(bindTenant(tenantId));
    await fx.admin.query('GRANT DELETE ON portal.demo_upgrade_hold TO portal_tenant');
    await fx.admin.query(cut);
    try {
      // The committed clause is what keeps the hold: without it the login's delete goes through.
      expect(await loginDeletesHold(tenantId, hold.holdId)).toBe(1);
    } finally {
      await fx.admin.query(FROZEN);
      await fx.admin.query('REVOKE DELETE ON portal.demo_upgrade_hold FROM portal_tenant');
    }
  });
});
