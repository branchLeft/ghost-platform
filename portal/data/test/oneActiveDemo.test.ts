import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountHasActiveDemoError } from '../src/demoAccount.js';
import { OwnerDb } from '../src/owner/index.js';
import { createFixture, type Fixture } from './helpers.js';

// Issue workspace#4346: an account holds at most one active demo. The rule is a trigger on the
// register (migration 0052), so these run against the migrated database in CI: the claim path
// (`OwnerDb.registerTenant`) must reach it and map its refusal to AccountHasActiveDemoError.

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

/** Ends a claimed demo: KILLED is a terminal state, so the account's slot is free again. */
async function kill(demoId: string): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.demo_state_event (demo_id, sequence, previous_sequence, from_state, to_state)
     VALUES ($1, 3, 2, 'CLAIMED', 'KILLED')`,
    [demoId]
  );
}

const register = (zitadelOrgId: string, demoId?: string) =>
  owner.registerTenant({ tenantId: randomUUID(), zitadelOrgId, kind: 'DEMO', demoId });

describe('one active demo per account (migration 0052)', () => {
  it('accepts the first active demo of an organisation', async () => {
    const demo = await newDemo();
    await claim(demo);
    await expect(register('org-one-first', demo)).resolves.toBeUndefined();
  });

  it('refuses a second active demo for the same organisation with the named error', async () => {
    const first = await newDemo();
    await claim(first);
    await register('org-one-second', first);
    const second = await newDemo();
    await claim(second);
    await expect(register('org-one-second', second)).rejects.toBeInstanceOf(
      AccountHasActiveDemoError
    );
  });

  it('refuses a demo with no demo id beside an active one (such rows count too)', async () => {
    await register('org-one-unstated');
    await expect(register('org-one-unstated')).rejects.toBeInstanceOf(AccountHasActiveDemoError);
  });

  it('accepts a new demo for an organisation after its first is KILLED', async () => {
    const first = await newDemo();
    await claim(first);
    await register('org-one-after-kill', first);
    await kill(first);
    await expect(register('org-one-after-kill', await newDemo())).resolves.toBeUndefined();
  });

  it('does not refuse a demo for another organisation', async () => {
    const mine = await newDemo();
    await claim(mine);
    await register('org-one-other-a', mine);
    await expect(register('org-one-other-b', await newDemo())).resolves.toBeUndefined();
  });

  it('holds the database rule the SQL script checks (test/sql/one_active_demo_per_account.sql)', async () => {
    const script = readFileSync(
      new URL('./sql/one_active_demo_per_account.sql', import.meta.url),
      'utf8'
    );
    // The script ends in ROLLBACK and raises on any failed check, so it leaves no rows.
    await expect(fx.admin.query(script)).resolves.toBeDefined();
  });
});
