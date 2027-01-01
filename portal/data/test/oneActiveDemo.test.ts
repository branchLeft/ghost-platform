import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountHasActiveDemoError } from '../src/demoAccount.js';
import { OwnerDb } from '../src/owner/index.js';
import { createFixture, type Fixture } from './helpers.js';

// Issue workspace#4346: an account holds at most one active demo. The rule is a trigger on the
// register (migration 0053); these run against the migrated database in CI.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A demo request the way the database holds one; returns its id. */
async function newDemo(): Promise<string> {
  const demoId = randomUUID();
  await fx.admin.query(
    `INSERT INTO portal.demo_request (demo_id, verified_subject, verified_address,
       publication_name, new_to_ghost, outlet_type, explainer_wording)
     VALUES ($1, 'Test Subject', $2, 'Test Publication', true, 'local', 'Explainer.')`,
    [demoId, `${demoId}@example.invalid`]
  );
  return demoId;
}

/** Walks a demo from VERIFIED to CLAIMED, as the lifecycle does. */
async function claim(demoId: string): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.demo_state_event (demo_id, sequence, to_state) VALUES ($1, 1, 'VERIFIED')`,
    [demoId]
  );
  await fx.admin.query(
    `INSERT INTO portal.demo_state_event (demo_id, sequence, previous_sequence, from_state, to_state)
     VALUES ($1, 2, 1, 'VERIFIED', 'CLAIMED')`,
    [demoId]
  );
}

const register = (zitadelOrgId: string, demoId?: string) =>
  owner.registerTenant({ tenantId: randomUUID(), zitadelOrgId, kind: 'DEMO', demoId });

describe('one active demo per account (migration 0053)', () => {
  it('refuses the loser of two concurrent first claims with the named error, not a raw one', async () => {
    const [a, b] = [await newDemo(), await newDemo()];
    await claim(a);
    await claim(b);
    const results = await Promise.allSettled([
      register('org-one-race', a),
      register('org-one-race', b),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(AccountHasActiveDemoError);
  });
});
