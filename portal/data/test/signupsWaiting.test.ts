import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb, SignupCapacityError } from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// `portal.signups_waiting()` is the one number of sign-ups that wait for approval. The cap in
// `portal.accept_signup` reads it, and the monitoring reads it through the look login. These
// tests hold the two to one number, and hold what is counted to the rule the cap has always had.

const CAP = 500;
const MIGRATION = readFileSync(
  new URL('../drizzle/0041_signups_waiting.sql', import.meta.url),
  'utf8'
);
const FUNCTION_TEXT = /CREATE OR REPLACE FUNCTION portal\.accept_signup[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];
const COUNT_LINE = 'SELECT portal.signups_waiting() INTO v_unapproved;';

let fx: Fixture;
let prospect: ProspectDb;
let counter = 0;
const subjectOf = (): string => `waiting-subject-${(counter += 1)}`;

async function waiting(): Promise<number> {
  const result = await fx.admin.query('SELECT portal.signups_waiting()::int AS n');
  return Number((result.rows[0] as { n: number }).n);
}

/** `n` sign-ups waiting, as strangers would have left them, under `prefix`. */
async function fill(prefix: string, n: number): Promise<void> {
  await fx.admin.query(
    `WITH a AS (
       INSERT INTO portal.account (identity_org_id)
       SELECT '${prefix}-org-' || g FROM generate_series(1, ${n}) AS g
       RETURNING account_id, identity_org_id)
     INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id)
     SELECT gen_random_uuid(), identity_org_id, 'REAL', '${prefix}-' || split_part(identity_org_id, '-', 3), account_id FROM a`
  );
}

/** The owner approves up to `limit` waiting sign-ups whose name starts with `prefix`. */
async function approve(prefix: string, limit: number): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes)
     SELECT gen_random_uuid(), r.tenant_id, now(), ARRAY['setup']::text[]
       FROM portal.tenant_register r
      WHERE r.tenant_name LIKE $1
        AND NOT EXISTS (SELECT 1 FROM portal.approval a WHERE a.tenant_id = r.tenant_id)
      LIMIT $2`,
    [`${prefix}%`, limit]
  );
}

async function winners(names: string[]): Promise<{ created: number; refused: number }> {
  const results = await Promise.allSettled(names.map((n) => prospect.signUp(subjectOf(), n)));
  return {
    created: results.filter((r) => r.status === 'fulfilled').length,
    refused: results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof SignupCapacityError
    ).length,
  };
}

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
}, 60000);

afterAll(async () => {
  await fx.close();
});

async function mutated<T>(from: string, to: string, work: () => Promise<T>): Promise<T> {
  if (FUNCTION_TEXT === undefined) throw new Error('the migration holds no sign-up function');
  if (FUNCTION_TEXT.split(from).length !== 2) throw new Error('the target must occur exactly once');
  await fx.admin.query(FUNCTION_TEXT.replace(from, to));
  try {
    return await work();
  } finally {
    await fx.admin.query(FUNCTION_TEXT);
  }
}

describe('the number waiting and the cap agree at the boundary', () => {
  it('starts at none waiting', async () => {
    expect(await waiting()).toBe(0);
  });

  it('at 499 waiting, the number says 499 and the cap takes one more', async () => {
    await fill('cnt', CAP - 1);
    expect(await waiting()).toBe(CAP - 1);
    expect(await prospect.signUp(subjectOf(), 'cnt-last-a')).toBe('created');
    expect(await waiting()).toBe(CAP);
  });

  it('at 500 waiting, the cap refuses, and the number still says 500', async () => {
    await expect(prospect.signUp(subjectOf(), 'cnt-over-a')).rejects.toThrow(SignupCapacityError);
    expect(await waiting()).toBe(CAP);
  });

  it('at 501 waiting, the cap refuses, and the number says 501', async () => {
    await fill('over', 1);
    expect(await waiting()).toBe(CAP + 1);
    await expect(prospect.signUp(subjectOf(), 'cnt-over-b')).rejects.toThrow(SignupCapacityError);
  });

  it('two sign-ups at once for the last place: one is taken, one refused', async () => {
    await approve('over-', 1);
    await approve('cnt-', 1);
    expect(await waiting()).toBe(CAP - 1);
    expect(await winners(['race-a', 'race-b'])).toEqual({ created: 1, refused: 1 });
    expect(await waiting()).toBe(CAP);
  });
});

describe('what is counted', () => {
  // One row of each kind, each changes the number by its own amount and no other. A register
  // row needs its account, so each insert makes both.
  const row = (org: string, kind: string, name: string | null): string =>
    `WITH a AS (INSERT INTO portal.account (identity_org_id) VALUES ('${org}') RETURNING account_id)
     INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id)
     SELECT gen_random_uuid(), '${org}', '${kind}', ${name === null ? 'NULL' : `'${name}'`}, account_id FROM a
     RETURNING tenant_id`;
  async function delta(insert: string, expected: number, label: string): Promise<void> {
    const before = await waiting();
    await fx.admin.query(insert);
    expect((await waiting()) - before, label).toBe(expected);
  }

  it('counts a sign-up nobody approved', async () => {
    await delta(
      row('count-org-unapproved', 'REAL', 'count-unapproved'),
      1,
      'an unapproved sign-up'
    );
  });

  it('does not count a sign-up the owner approved', async () => {
    await delta(
      `${row('count-org-approved', 'REAL', 'count-approved')};
       INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes)
       SELECT gen_random_uuid(), r.tenant_id, now(), ARRAY['setup']::text[]
         FROM portal.tenant_register r WHERE r.tenant_name = 'count-approved'`,
      0,
      'an approved sign-up'
    );
  });

  it('does not count a demo', async () => {
    await delta(row('count-org-demo', 'DEMO', 'count-demo'), 0, 'a demo');
  });

  it('does not count a register row with no name', async () => {
    await delta(row('count-org-noname', 'REAL', null), 0, 'a row with no name');
  });
});

describe('sabotage: the number and the count the cap uses must be one', () => {
  it('with the cap counting on its own, the cap and the number disagree: the agreement test would be red', async () => {
    // Everything so far is settled. Fill to the cap, approve one: the number says 499, while a
    // count that forgets the approval still says 500.
    await approve('', 100000);
    await fill('sab', CAP);
    await approve('sab-', 1);
    expect(await waiting(), 'the number is one below the cap').toBe(CAP - 1);
    await mutated(
      COUNT_LINE,
      `SELECT count(*) INTO v_unapproved FROM portal.tenant_register AS r
        WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL;`,
      async () => {
        await expect(
          prospect.signUp(subjectOf(), 'sab-own-count'),
          'a count that differs by one condition refuses where the number allows'
        ).rejects.toThrow(SignupCapacityError);
      }
    );
    expect(await prospect.signUp(subjectOf(), 'sab-restored'), 'the committed count takes it').toBe(
      'created'
    );
  });
});
