import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb, SignupCapacityError } from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The register is a shared resource: the approval API stops answering above 10,000
// rows, so strangers must not be able to fill it with sign-ups nobody approves.
// `accept_signup` refuses a new sign-up once 500 wait for approval, under its lock.

const CAP = 500;
const MIGRATION = readFileSync(
  new URL('../drizzle/0033_signup_reserved_name.sql', import.meta.url),
  'utf8'
);
const FUNCTION_TEXT = /CREATE (?:OR REPLACE )?FUNCTION portal\.accept_signup[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];
const CAP_CHECK = 'IF v_unapproved >= signup_cap THEN';
const LOCK = "PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));";

let fx: Fixture;
let prospect: ProspectDb;
let counter = 0;
const subjectOf = (): string => `cap-subject-${(counter += 1)}`;

async function held(): Promise<number> {
  const result = await fx.admin.query(
    `SELECT count(*)::int AS n FROM portal.tenant_register r
      WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM portal.approval a WHERE a.tenant_id = r.tenant_id)`
  );
  return Number((result.rows[0] as { n: number }).n);
}

async function registerRows(): Promise<number> {
  const result = await fx.admin.query('SELECT count(*)::int AS n FROM portal.tenant_register');
  return Number((result.rows[0] as { n: number }).n);
}

/** The owner approves every waiting sign-up whose name starts with `prefix`. */
async function approve(prefix: string, limit = 1000): Promise<void> {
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

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
  await fill('capfill', CAP - 1);
}, 60000);

afterAll(async () => {
  await fx.close();
});

async function mutated<T>(from: string, to: string, work: () => Promise<T>): Promise<T> {
  if (FUNCTION_TEXT === undefined) throw new Error('the migration holds no sign-up function');
  if (FUNCTION_TEXT.split(from).length !== 2) throw new Error('the target must occur exactly once');
  const replace = (text: string): string =>
    text.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(FUNCTION_TEXT.replace(from, to)));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(FUNCTION_TEXT));
  }
}

describe('sign-ups waiting for approval are capped', () => {
  it('starts one below the cap', async () => {
    expect(await held()).toBe(CAP - 1);
  });

  it('lets only one of eight racing visitors take the last place', async () => {
    const result = await winners(Array.from({ length: 8 }, (_, i) => `last-place-${i}`));
    expect(result).toEqual({ created: 1, refused: 7 });
    expect(await held()).toBe(CAP);
  });

  it('refuses a new sign-up at the cap, leaving no row and naming nothing', async () => {
    const rows = await registerRows();
    const refusal = await prospect.signUp(subjectOf(), 'over-the-cap').catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(SignupCapacityError);
    expect((refusal as Error).message).not.toContain('over-the-cap');
    expect(await registerRows()).toBe(rows);
  });

  it('logs a line an alert can match when it refuses', async () => {
    const client = await fx.admin.connect();
    const notices: string[] = [];
    client.on('notice', (n) => notices.push(String(n.message)));
    try {
      await client
        .query('SELECT portal.accept_signup($1, $2)', [subjectOf(), 'over-the-cap-too'])
        .catch(() => undefined);
    } finally {
      client.removeAllListeners('notice');
      client.release();
    }
    expect(notices.filter((m) => m.includes('signup_capacity'))).toHaveLength(1);
  });

  it('still answers a repeat of a sign-up already held', async () => {
    // The visitor who took the last place asks again.
    const found = await fx.admin.query(
      `SELECT tenant_name FROM portal.tenant_register WHERE tenant_name LIKE 'last-place-%'`
    );
    expect(found.rows).toHaveLength(1);
    // Its subject is not known here, so sign one up under a fresh subject after an approval.
    await approve('capfill-', 1);
    const subject = subjectOf();
    expect(await prospect.signUp(subject, 'repeat-at-cap')).toBe('created');
    expect(await held()).toBe(CAP);
    expect(await prospect.signUp(subject, 'repeat-at-cap')).toBe('repeat');
  });

  it('takes sign-ups again once the owner approves some, and not before', async () => {
    await approve('capfill-', 2);
    expect(await held()).toBe(CAP - 2);
    expect((await winners(['room-one', 'room-two', 'room-three'])).created).toBe(2);
    await expect(prospect.signUp(subjectOf(), 'room-four')).rejects.toThrow(SignupCapacityError);
  });
});

describe('sabotage: the cap', () => {
  it('with the cap check cut out, a sign-up over the cap is taken: the cap test would be red', async () => {
    await mutated(CAP_CHECK, 'IF false THEN', async () => {
      expect(await prospect.signUp(subjectOf(), 'cap-cut-out')).toBe('created');
    });
    expect(await held()).toBeGreaterThan(CAP);
  });

  it('with the lock cut out, racing sign-ups pass the check together: the race test would be red', async () => {
    // Everything so far is approved; settle at one below the cap, race, and approve the winners.
    await approve('', 100000);
    await fill('refill', CAP - 1);
    expect(await held()).toBe(CAP - 1);
    const counts: number[] = [];
    await mutated(LOCK, 'NULL;', async () => {
      for (let n = 0; n < 40 && counts.every((c) => c <= 1); n += 1) {
        const names = Array.from({ length: 8 }, (_, i) => `race${n}-${i}`);
        counts.push((await winners(names)).created);
        await approve(`race${n}-`);
      }
    });
    expect(Math.max(...counts)).toBeGreaterThan(1);
  });
});
