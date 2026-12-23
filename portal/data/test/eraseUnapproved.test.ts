import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import {
  DemoRequestErasureOwedError,
  ProspectDb,
  SignupErasureOwedError,
} from '../src/prospect/index.js';
import { signupKeyFor } from '../src/signup.js';
import { createFixture, trialRequest, type Fixture } from './helpers.js';

// What is owed to a customer who was never approved and asked to erase their records
// (migration 0039). Each rule is proven twice: the scenario runs against the committed
// text (the rule holds) and against the same text with that one rule cut out (the harm
// shows). A mutation that matches nothing throws, so a cut cannot become a no-op.

const MIGRATION = readFileSync(
  new URL('../drizzle/0039_erase_unapproved.sql', import.meta.url),
  'utf8'
);
const EXPIRY = /CREATE FUNCTION portal\.expire_signups[\s\S]*?\n\$\$;/.exec(MIGRATION)?.[0];
const SETTLED = /CREATE FUNCTION portal\.erasure_owed_settled[\s\S]*?\n\$\$;/.exec(MIGRATION)?.[0];
// The sign-up function is read from the migration that last replaced it (0041).
const SIGNUP_MIGRATION = readFileSync(
  new URL('../drizzle/0041_signups_waiting.sql', import.meta.url),
  'utf8'
);
const ACCEPT = /CREATE OR REPLACE FUNCTION portal\.accept_signup\(p_subject[\s\S]*?\n\$\$;/.exec(
  SIGNUP_MIGRATION
)?.[0];
const DEMO = /CREATE FUNCTION portal\.demo_request_erasure_owed[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];

type Edit = readonly [from: string, to: string, times: number];

let fx: Fixture;
let prospect: ProspectDb;
let owner: OwnerDb;
let counter = 0;

interface Sign {
  readonly subject: string;
  readonly name: string;
  readonly tenantId: string;
  readonly accountId: string;
  readonly key: string;
}

/** Every sign-up a test makes, so each test leaves nothing behind for the next one. */
const made: Sign[] = [];

/** A name of letters only: the look-alike check reads digits and letters together. */
const alpha = (value: number): string =>
  value.toString(26).replace(/[0-9]/g, (d) => String.fromCharCode(97 + Number(d)));

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

afterEach(async () => {
  for (const who of made.splice(0)) {
    await fx.admin.query('DELETE FROM portal.erasure_owed WHERE signup_key = $1', [who.key]);
    for (const table of ['tenant_erasure_request', 'tenant_billing', 'tenant_history']) {
      await fx.admin.query(`DELETE FROM portal.${table} WHERE tenant_id = $1`, [who.tenantId]);
    }
    await fx.admin.query('DELETE FROM portal.tenant_register WHERE tenant_id = $1', [who.tenantId]);
    await fx.admin.query('DELETE FROM portal.account WHERE account_id = $1', [who.accountId]);
  }
});

/** A sign-up as the visitor makes it, then dated `age` ago. */
async function signUp(age: string): Promise<Sign> {
  counter += 1;
  const subject = `erase-subject-${counter}`;
  const name = `pub${alpha(counter)}x`;
  await prospect.signUp(subject, name);
  const found = await fx.admin.query(
    'SELECT tenant_id, account_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  const row = found.rows[0] as { tenant_id: string; account_id: string };
  await fx.admin.query(
    'UPDATE portal.tenant_register SET created_at = now() - $2::interval WHERE tenant_id = $1',
    [row.tenant_id, age]
  );
  const who: Sign = {
    subject,
    name,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    key: signupKeyFor(subject),
  };
  made.push(who);
  return who;
}

/** The person asks for everything of theirs to be erased, `age` ago. */
async function asks(who: Sign, age = '1 minute'): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.tenant_erasure_request (tenant_id, requested_at)
     VALUES ($1, now() - $2::interval)`,
    [who.tenantId, age]
  );
}

async function registered(who: Sign): Promise<boolean> {
  const r = await fx.admin.query('SELECT 1 FROM portal.tenant_register WHERE tenant_id = $1', [
    who.tenantId,
  ]);
  return r.rows.length === 1;
}

async function requested(who: Sign): Promise<boolean> {
  const r = await fx.admin.query(
    "SELECT 1 FROM portal.tenant_erasure_request WHERE tenant_id = $1 AND status = 'requested'",
    [who.tenantId]
  );
  return r.rows.length === 1;
}

async function owedFor(who: Sign): Promise<{ requested_at: Date }[]> {
  const r = await fx.admin.query(
    'SELECT requested_at FROM portal.erasure_owed WHERE signup_key = $1',
    [who.key]
  );
  return r.rows as { requested_at: Date }[];
}

async function setBilling(who: Sign, state: string, reference: string | null): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.tenant_billing (tenant_id, payment_state, billing_reference)
     VALUES ($1, $2, $3)`,
    [who.tenantId, state, reference]
  );
}

/** Runs `work` with one function's text changed as `edits` say, then puts the committed text back. */
async function mutated<T>(
  text: string | undefined,
  edits: readonly Edit[],
  work: () => Promise<T>
): Promise<T> {
  if (text === undefined) throw new Error('the migration holds no such function');
  let body = text;
  for (const [from, to, times] of edits) {
    if (body.split(from).length !== times + 1) {
      throw new Error(`the target must occur exactly ${times} time(s): ${from.slice(0, 60)}`);
    }
    body = body.split(from).join(to);
  }
  const replace = (value: string): string =>
    value.replace(/^CREATE (OR REPLACE )?FUNCTION/, 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(body));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(text));
  }
}

/** Runs one statement as the owner role, in its own transaction. */
async function asOwner(text: string, values: unknown[] = []): Promise<unknown> {
  const client = await fx.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE portal_owner');
    const result = await client.query(text, values);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function refusal(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('erasure: what is let go and what is owed', () => {
  it('keeps an approved sign-up that asked, and leaves nothing owed', async () => {
    const approved = await signUp('31 days');
    await asks(approved);
    await owner.expireSignups([approved.tenantId]);
    expect(await registered(approved)).toBe(true);
    expect(await owedFor(approved)).toEqual([]);
  });

  it('keeps a sign-up named in the list while another person who asked is carried out', async () => {
    const kept = await signUp('31 days');
    await asks(kept);
    const gone = await signUp('31 days');
    await asks(gone);
    await owner.expireSignups([kept.tenantId]);
    expect(await registered(kept)).toBe(true);
    expect(await registered(gone)).toBe(false);
    expect(await owedFor(gone)).toHaveLength(1);
    expect(await owedFor(kept)).toEqual([]);
  });

  it('keeps a paid sign-up that asked', async () => {
    const paid = await signUp('31 days');
    await setBilling(paid, 'paid', null);
    await asks(paid);
    await owner.expireSignups([]);
    expect(await registered(paid)).toBe(true);
  });

  it('keeps a sign-up that asked and has an invoice reference, also at 31 days, and counts it held back', async () => {
    const invoiced = await signUp('31 days');
    await setBilling(invoiced, 'unpaid', 'INV-0000042');
    await asks(invoiced);
    const result = await owner.expireSignups([]);
    expect(result.heldBack).toBe(1);
    expect(await registered(invoiced)).toBe(true);
    expect(await requested(invoiced)).toBe(true);
    expect(await owedFor(invoiced)).toEqual([]);
  });

  it('keeps a young sign-up that asked and is marked overdue with no reference typed', async () => {
    const overdue = await signUp('5 days');
    await setBilling(overdue, 'overdue', null);
    await asks(overdue);
    const result = await owner.expireSignups([]);
    expect(result.heldBack).toBe(1);
    expect(await registered(overdue)).toBe(true);
    expect(await requested(overdue)).toBe(true);
    expect(await owedFor(overdue)).toEqual([]);
  });

  it('keeps a sign-up over 30 days that has an invoice reference and did not ask, with its billing record', async () => {
    const invoiced = await signUp('60 days');
    await setBilling(invoiced, 'unpaid', 'INV-0000045');
    expect(await owner.expireSignups([])).toEqual({ freed: 0, heldBack: 1 });
    expect(await registered(invoiced)).toBe(true);
    expect((await owner.billingOf(invoiced.tenantId))?.billingReference).toBe('INV-0000045');
  });

  it('keeps a sign-up over 30 days that is overdue and did not ask, and lets it go once the mark is cleared', async () => {
    const overdue = await signUp('60 days');
    await owner.setPaymentState(overdue.tenantId, 'overdue');
    expect(await owner.expireSignups([])).toEqual({ freed: 0, heldBack: 1 });
    expect(await registered(overdue)).toBe(true);
    await owner.setPaymentState(overdue.tenantId, 'unpaid');
    expect(await owner.expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect(await registered(overdue)).toBe(false);
  });

  it('lets a sign-up that asked go when its billing row says unpaid and names no invoice', async () => {
    const who = await signUp('5 days');
    await setBilling(who, 'unpaid', null);
    await asks(who);
    await owner.expireSignups([]);
    expect(await registered(who)).toBe(false);
    expect(await owedFor(who)).toHaveLength(1);
  });

  it('keeps a placed sign-up that asked, and counts it held back', async () => {
    const placed = await signUp('31 days');
    await fx.admin.query("UPDATE portal.tenant_register SET ring = 'entry' WHERE tenant_id = $1", [
      placed.tenantId,
    ]);
    await asks(placed);
    const result = await owner.expireSignups([]);
    expect(result.heldBack).toBe(1);
    expect(await registered(placed)).toBe(true);
  });

  it('refuses a null list and a null inside it before anything is let go', async () => {
    const old = await signUp('31 days');
    const whole = await refusal(asOwner('SELECT * FROM portal.expire_signups(NULL)'));
    const inside = await refusal(
      asOwner('SELECT * FROM portal.expire_signups(ARRAY[NULL]::uuid[])')
    );
    expect((whole as Error).message).toMatch(/missing or holds a null/);
    expect((inside as Error).message).toMatch(/missing or holds a null/);
    expect(await registered(old)).toBe(true);
  });

  it('does not let go a young sign-up because another person asked', async () => {
    const young = await signUp('5 days');
    const other = await signUp('31 days');
    await asks(other);
    await owner.expireSignups([]);
    expect(await registered(young)).toBe(true);
    expect(await registered(other)).toBe(false);
  });

  it('lets a young sign-up go on request, and leaves exactly one owed row with the moment asked', async () => {
    const who = await signUp('5 days');
    await asks(who, '3 days');
    const at = await fx.admin.query(
      'SELECT requested_at FROM portal.tenant_erasure_request WHERE tenant_id = $1',
      [who.tenantId]
    );
    const asked = (at.rows[0] as { requested_at: Date }).requested_at;
    await owner.expireSignups([]);
    expect(await registered(who)).toBe(false);
    const owed = await owedFor(who);
    expect(owed).toHaveLength(1);
    expect(owed[0]?.requested_at).toEqual(asked);
  });

  it('lets a sign-up over 30 days that asked go, leaving one owed row', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    expect(await registered(who)).toBe(false);
    expect(await owedFor(who)).toHaveLength(1);
  });

  it('lets a sign-up over 30 days go by age alone, and owes nothing', async () => {
    const who = await signUp('31 days');
    await owner.expireSignups([]);
    expect(await registered(who)).toBe(false);
    expect(await owedFor(who)).toEqual([]);
  });

  it('holds back a sign-up with a request and an invoice reference: the request stays and nothing is owed', async () => {
    const who = await signUp('31 days');
    await setBilling(who, 'unpaid', 'INV-0000043');
    await asks(who);
    await owner.expireSignups([]);
    expect(await requested(who)).toBe(true);
    expect(await owedFor(who)).toEqual([]);
  });

  it('keeps the owed row while one moment is set, and removes it once both are', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    await fx.admin.query(
      'UPDATE portal.erasure_owed SET account_removed_at = now() WHERE signup_key = $1',
      [who.key]
    );
    expect(await owedFor(who)).toHaveLength(1);
    await fx.admin.query(
      'UPDATE portal.erasure_owed SET trials_erased_at = now() WHERE signup_key = $1',
      [who.key]
    );
    expect(await owedFor(who)).toEqual([]);
  });

  it('refuses a new sign-up for a person owed erasure, and not for another person', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    const again = await refusal(prospect.signUp(who.subject, 'pubagain'));
    expect(again).toBeInstanceOf(SignupErasureOwedError);
    const other = await signUp('1 day');
    expect(other.key).not.toBe(who.key);
  });

  it('refuses a new trial for a person owed erasure, and not for another person', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    const trial = await refusal(prospect.submit(trialRequest(who.subject)));
    expect(trial).toBeInstanceOf(DemoRequestErasureOwedError);
    await expect(prospect.submit(trialRequest(`other-${counter}`))).resolves.toBeDefined();
  });

  it('gives the owner role the table alone, and neither visitor role can read or write it', async () => {
    const r = await fx.admin.query(
      `SELECT r.rolname,
              has_table_privilege(r.rolname, 'portal.erasure_owed', 'SELECT') AS can_read,
              has_table_privilege(r.rolname, 'portal.erasure_owed', 'INSERT') AS can_insert,
              has_table_privilege(r.rolname, 'portal.erasure_owed', 'UPDATE') AS can_update,
              has_table_privilege(r.rolname, 'portal.erasure_owed', 'DELETE') AS can_delete
         FROM pg_roles r
        WHERE r.rolname IN ('portal_owner', 'portal_tenant', 'portal_prospect')
        ORDER BY 1`
    );
    const found = r.rows as Array<Record<string, unknown>>;
    expect(found.find((x) => x['rolname'] === 'portal_owner')).toMatchObject({
      can_read: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
    });
    for (const role of ['portal_tenant', 'portal_prospect']) {
      expect(found.find((x) => x['rolname'] === role)).toMatchObject({
        can_read: false,
        can_insert: false,
        can_update: false,
        can_delete: false,
      });
    }
  });
});

describe('sabotage: what is let go and what is owed, each rule cut out', () => {
  it('approved by the list: with the list cut out, the approved sign-up that asked is let go', async () => {
    const approved = await signUp('31 days');
    await asks(approved);
    await mutated(
      EXPIRY,
      [
        ['AND NOT (r.tenant_id = ANY (p_approved))', 'AND true', 1],
        ['IF v_tenant = ANY (p_approved)', 'IF false', 1],
      ],
      () => owner.expireSignups([approved.tenantId])
    );
    expect(await registered(approved)).toBe(false);
  });

  it('invoice reference: with the hold cut out, a sign-up that asked and has an invoice is let go at 31 days', async () => {
    const invoiced = await signUp('31 days');
    await setBilling(invoiced, 'unpaid', 'INV-0000044');
    await asks(invoiced);
    await mutated(EXPIRY, [['b.billing_reference IS NOT NULL OR', 'false OR', 1]], () =>
      owner.expireSignups([])
    );
    expect(await registered(invoiced)).toBe(false);
  });

  it('not only on request: with the hold tied to a request again, an old sign-up with an invoice is let go', async () => {
    const invoiced = await signUp('60 days');
    await setBilling(invoiced, 'unpaid', 'INV-0000046');
    await mutated(
      EXPIRY,
      [
        [
          "AND (b.billing_reference IS NOT NULL OR b.payment_state <> 'unpaid')",
          "AND EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e WHERE e.tenant_id = v_tenant) AND (b.billing_reference IS NOT NULL OR b.payment_state <> 'unpaid')",
          1,
        ],
      ],
      () => owner.expireSignups([])
    );
    expect(await registered(invoiced)).toBe(false);
  });

  it('overdue: with the payment state cut out, a sign-up that asked and is overdue is let go', async () => {
    const overdue = await signUp('5 days');
    await setBilling(overdue, 'overdue', null);
    await asks(overdue);
    await mutated(EXPIRY, [["OR b.payment_state <> 'unpaid'", 'OR false', 1]], () =>
      owner.expireSignups([])
    );
    expect(await registered(overdue)).toBe(false);
  });

  it('null list: with the refusal cut out, a null list is accepted and not refused', async () => {
    const outcome = await mutated(
      EXPIRY,
      [['IF p_approved IS NULL OR EXISTS', 'IF false OR EXISTS', 1]],
      () => refusal(asOwner('SELECT * FROM portal.expire_signups(NULL)'))
    );
    expect(outcome).toBeUndefined();
  });

  it('request as a candidate: with the request cut out, a young sign-up that asked is not let go', async () => {
    const young = await signUp('5 days');
    await asks(young);
    await mutated(
      EXPIRY,
      [
        [
          'OR EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e',
          'OR false AND EXISTS (SELECT 1 FROM portal.tenant_erasure_request AS e',
          2,
        ],
      ],
      () => owner.expireSignups([])
    );
    expect(await registered(young)).toBe(true);
  });

  it('owed row: with the row not written, the sign-up is let go and nothing is owed', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await mutated(EXPIRY, [['IF v_requested_at IS NOT NULL THEN', 'IF false THEN', 1]], () =>
      owner.expireSignups([])
    );
    expect(await registered(who)).toBe(false);
    expect(await owedFor(who)).toEqual([]);
  });

  it('earliest moment: with the earlier moment not kept, a later request overwrites the owed one', async () => {
    const who = await signUp('31 days');
    await fx.admin.query(
      `INSERT INTO portal.erasure_owed (signup_key, requested_at) VALUES ($1, now() - interval '10 days')`,
      [who.key]
    );
    await asks(who, '2 days');
    await mutated(
      EXPIRY,
      [
        [
          'LEAST(portal.erasure_owed.requested_at, EXCLUDED.requested_at)',
          'EXCLUDED.requested_at',
          1,
        ],
      ],
      () => owner.expireSignups([])
    );
    const owed = await owedFor(who);
    const tenDaysAgo = Date.now() - 10 * 24 * 3600 * 1000;
    expect(owed).toHaveLength(1);
    expect(new Date(owed[0]!.requested_at).getTime()).toBeGreaterThan(tenDaysAgo + 3600 * 1000);
  });

  it('both moments: with only the account moment checked, one moment alone deletes the owed row', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    await mutated(
      SETTLED,
      [
        [
          'IF NEW.account_removed_at IS NOT NULL AND NEW.trials_erased_at IS NOT NULL THEN',
          'IF NEW.account_removed_at IS NOT NULL THEN',
          1,
        ],
      ],
      () =>
        fx.admin.query(
          'UPDATE portal.erasure_owed SET account_removed_at = now() WHERE signup_key = $1',
          [who.key]
        )
    );
    expect(await owedFor(who)).toEqual([]);
  });

  it('sign-up refusal: with the owed check cut out, the person owed erasure signs up again', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    const again = await mutated(
      ACCEPT,
      [['o.signup_key = v_key) THEN', 'false AND o.signup_key = v_key) THEN', 1]],
      () => refusal(prospect.signUp(who.subject, 'pubagain'))
    );
    expect(again).toBeUndefined();
  });

  it('trial refusal: with the owed check cut out, the person owed erasure starts a trial', async () => {
    const who = await signUp('31 days');
    await asks(who);
    await owner.expireSignups([]);
    const trial = await mutated(
      DEMO,
      [['WHERE o.signup_key = encode(', 'WHERE false AND o.signup_key = encode(', 1]],
      () => refusal(prospect.submit(trialRequest(who.subject)))
    );
    expect(trial).toBeUndefined();
  });
});
