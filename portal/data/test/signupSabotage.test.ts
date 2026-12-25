import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb, TenantNotRegisteredError } from '../src/owner/index.js';
import {
  ProspectDb,
  SignupAlreadyOpenError,
  TenantNameLookalikeError,
  TenantNameReservedError,
} from '../src/prospect/index.js';
import { signupKeyFor } from '../src/signup.js';
import { COMMENT_CHECKS, TenantDb } from '../src/tenant/index.js';
import { createFixture, ORG_A, type Fixture } from './helpers.js';

// Each control of the sign-up function is proven by sabotage: the same scenario
// runs against the function as committed (the control holds) and against the same
// function with that one protection cut out (the harm happens). The mutated text
// is the committed migration's own, changed once, and a change that matches
// nothing throws, so a sabotage cannot turn into a no-op when the function moves.

const MIGRATION = readFileSync(
  new URL('../drizzle/0039_erase_unapproved.sql', import.meta.url),
  'utf8'
);
const FUNCTION_TEXT = /CREATE (?:OR REPLACE )?FUNCTION portal\.accept_signup[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];

const RESERVED_RAISE = `    RAISE EXCEPTION 'the sign-up name is reserved'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'signup_name_reserved';`;
const LOOKALIKE_RAISE = `    RAISE EXCEPTION 'the sign-up name is too like a name already held'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'signup_name_lookalike';`;
const LOCK = "PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));";
const REPEAT = "RETURN 'repeat';";
const LABEL = "PERFORM set_config('portal.changed_by', 'signup', true);";
const ORG = "v_org := 'pending:' || v_key;";

let fx: Fixture;
let prospect: ProspectDb;
let counter = 0;
const subjectOf = (): string => `sabotage-subject-${(counter += 1)}`;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  await fx.admin.query(
    'GRANT EXECUTE ON FUNCTION portal.accept_signup(text, text) TO portal_prospect'
  );
  await new OwnerDb(fx.owner).registerTenant({
    tenantId: '83000000-0000-4000-8000-000000000001',
    zitadelOrgId: 'org-sabotage-held',
    kind: 'REAL',
    tenantName: 'sabotage-held',
  });
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** Runs `work` with the function changed once from `from` to `to`, then puts the committed one back. */
async function mutated<T>(from: string, to: string, work: () => Promise<T>): Promise<T> {
  if (FUNCTION_TEXT === undefined) throw new Error('the migration holds no sign-up function');
  if (FUNCTION_TEXT.split(from).length !== 2) {
    throw new Error('the target must occur exactly once in the sign-up function');
  }
  const replace = (text: string): string =>
    text.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(FUNCTION_TEXT.replace(from, to)));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(FUNCTION_TEXT));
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

async function winners(spellings: string[]): Promise<number> {
  const results = await Promise.allSettled(spellings.map((s) => prospect.signUp(subjectOf(), s)));
  return results.filter((r) => r.status === 'fulfilled').length;
}

describe('sabotage: a reserved name is refused', () => {
  it('holds as committed', async () => {
    expect(await refusal(prospect.signUp(subjectOf(), 'monitoring'))).toBeInstanceOf(
      TenantNameReservedError
    );
  });

  it('with the refusal cut out, a platform name is taken: the reserved-name tests would be red', async () => {
    await mutated(RESERVED_RAISE, 'NULL;', async () => {
      expect(await prospect.signUp(subjectOf(), 'monitoring')).toBe('created');
    });
  });
});

describe('sabotage: a host of the estate is reserved', () => {
  it('holds as committed, with or without the hyphen', async () => {
    for (const name of ['edge-t', 'edget']) {
      expect(await refusal(prospect.signUp(subjectOf(), name))).toBeInstanceOf(
        TenantNameReservedError
      );
    }
  });

  it('with the host left off the list, it is taken in both spellings: the host test would be red', async () => {
    await mutated("'edge1', 'edge-t', ", "'edge1', ", async () => {
      expect(await prospect.signUp(subjectOf(), 'edget')).toBe('created');
    });
  });
});

describe('sabotage: a look-alike of a held name is refused', () => {
  it('holds as committed', async () => {
    expect(await refusal(prospect.signUp(subjectOf(), 'sab0tage-held'))).toBeInstanceOf(
      TenantNameLookalikeError
    );
  });

  it('with the refusal cut out, the look-alike is accepted: the look-alike tests would be red', async () => {
    await mutated(LOOKALIKE_RAISE, 'NULL;', async () => {
      expect(await prospect.signUp(subjectOf(), 'sab0tage-held')).toBe('created');
    });
  });
});

describe('sabotage: one sign-up at a time', () => {
  const round = (n: number): string[] =>
    ['twin', 'tw1n', 't-win', 'twln', 'twi-n'].map((s) => `race${n}-${s}`);

  it('holds as committed: look-alike spellings sent together give one winner, every round', async () => {
    for (let n = 0; n < 6; n += 1) expect(await winners(round(100 + n))).toBe(1);
  });

  it('with the lock cut out, look-alikes sent together can both win: the race test would be red', async () => {
    const counts: number[] = [];
    await mutated(LOCK, 'NULL;', async () => {
      for (let n = 0; n < 40 && counts.every((c) => c <= 1); n += 1) {
        counts.push(await winners(round(200 + n)));
      }
    });
    expect(Math.max(...counts)).toBeGreaterThan(1);
  });
});

describe('sabotage: the same sign-up again is one row', () => {
  it('holds as committed', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'repeat-control');
    expect(await prospect.signUp(subject, 'repeat-control')).toBe('repeat');
  });

  it('with the repeat answer cut out, the second try is refused as a second sign-up: the repeat test would be red', async () => {
    const subject = subjectOf();
    await prospect.signUp(subject, 'repeat-cut');
    await mutated(REPEAT, 'NULL;', async () => {
      expect(await refusal(prospect.signUp(subject, 'repeat-cut'))).toBeInstanceOf(
        SignupAlreadyOpenError
      );
    });
  });
});

describe('sabotage: the history label is the function own', () => {
  async function labelAfterForging(): Promise<string> {
    const name = `label-${(counter += 1)}-x`;
    const client = await fx.prospect.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_prospect');
      await client.query("SELECT set_config('portal.changed_by', 'forged-label', true)");
      await client.query('SELECT portal.accept_signup($1, $2)', [subjectOf(), name]);
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    const found = await fx.admin.query(
      `SELECT DISTINCT h.changed_by FROM portal.tenant_history h
         JOIN portal.tenant_register r ON r.tenant_id = h.tenant_id WHERE r.tenant_name = $1`,
      [name]
    );
    return String((found.rows[0] as { changed_by: string }).changed_by);
  }

  it('holds as committed', async () => {
    expect(await labelAfterForging()).toBe('signup');
  });

  it('with the label cut out, a forged label stands in the history: the label test would be red', async () => {
    await mutated(LABEL, 'NULL;', async () => {
      expect(await labelAfterForging()).toBe('forged-label');
    });
  });
});

describe('sabotage: the identity organisation is never the visitor own', () => {
  it('holds as committed: a subject equal to a real organisation makes a placeholder', async () => {
    await prospect.signUp(ORG_A, 'org-control');
    const found = await fx.admin.query(
      "SELECT zitadel_org_id FROM portal.tenant_register WHERE tenant_name = 'org-control'"
    );
    expect((found.rows[0] as { zitadel_org_id: string }).zitadel_org_id).toMatch(/^pending:/);
  });

  it('with the placeholder cut out, a fresh subject becomes the tenant organisation itself: the placeholder test would be red', async () => {
    const subject = subjectOf();
    await mutated(ORG, 'v_org := p_subject;', async () => {
      await prospect.signUp(subject, 'org-cut');
    });
    const found = await fx.admin.query(
      "SELECT zitadel_org_id FROM portal.tenant_register WHERE tenant_name = 'org-cut'"
    );
    expect((found.rows[0] as { zitadel_org_id: string }).zitadel_org_id).toBe(subject);
  });
});

// ---------------------------------------------------------------------------------------------
// An abandoned sign-up frees its name (migration 0030, replaced whole by 0034). Every rule of `portal.expire_signups`
// is proven the same way: the scenario runs against the function as committed (nothing is
// harmed) and against the same function with that one rule cut out (the harm shows).

const EXPIRY_MIGRATION = readFileSync(
  new URL('../drizzle/0039_erase_unapproved.sql', import.meta.url),
  'utf8'
);
const EXPIRY_TEXT = /CREATE (?:OR REPLACE )?FUNCTION portal\.expire_signups[\s\S]*?\n\$\$;/.exec(
  EXPIRY_MIGRATION
)?.[0];

const AGE = '(r.created_at <= now() - signup_expiry';
const APPROVAL_LISTED =
  'AND NOT EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = r.tenant_id)';
const APPROVAL_RECHECK =
  'OR EXISTS (SELECT 1 FROM portal.approval AS p WHERE p.tenant_id = v_tenant)';
const PAID_LISTED = "b.tenant_id = r.tenant_id AND b.payment_state = 'paid'";
const PAID_RECHECK = "b.tenant_id = v_tenant AND b.payment_state = 'paid'";
/** An invoice reference, or any payment state but unpaid: it would hold a paid sign-up back too. */
const MONEY_HELD = "(b.billing_reference IS NOT NULL OR b.payment_state <> 'unpaid')";
const SIGNED_UP = 'AND a.signup_key IS NOT NULL';
const PLACED_READ = '(r.ring IS NOT NULL OR r.host IS NOT NULL';
const PLACED_TEST = 'IF v_placed OR';
const REAL_ORGANISATION = "OR v_org <> 'pending:' || v_key THEN";
const SIGNUP_LOCK = "PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));";
const REGISTER_LOCK = 'FOR UPDATE OF r;';
const BILLING_LOCK =
  'PERFORM 1 FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant FOR UPDATE;';
const BILLING_DELETE = 'DELETE FROM portal.tenant_billing AS b WHERE b.tenant_id = v_tenant;';
const HISTORY_DELETE = 'DELETE FROM portal.tenant_history AS h WHERE h.tenant_id = v_tenant;';
const ACCOUNT_DELETE = 'DELETE FROM portal.account AS a\n       WHERE a.account_id = v_account';
const HELD_CATCH = 'EXCEPTION WHEN foreign_key_violation THEN';

type Edit = readonly [from: string, to: string, times: number];

/** Runs `work` with the expiry function changed as `edits` say, then puts the committed one back. */
async function expiryMutated<T>(edits: readonly Edit[], work: () => Promise<T>): Promise<T> {
  if (EXPIRY_TEXT === undefined) throw new Error('the migration holds no expiry function');
  let text = EXPIRY_TEXT;
  for (const [from, to, times] of edits) {
    if (text.split(from).length !== times + 1) {
      throw new Error(`the target must occur exactly ${times} time(s) in the expiry function`);
    }
    text = text.split(from).join(to);
  }
  const replace = (value: string): string =>
    value.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  await fx.admin.query(replace(text));
  try {
    return await work();
  } finally {
    await fx.admin.query(replace(EXPIRY_TEXT));
  }
}

interface Made {
  readonly name: string;
  readonly subject: string;
  readonly tenantId: string;
  readonly accountId: string;
}

let made = 0;
const owner = (): OwnerDb => new OwnerDb(fx.owner);

/** A sign-up as a visitor makes one, then dated `age` ago. Names are unique per call. */
async function signedUp(base: string, age: string): Promise<Made> {
  made += 1;
  const name = `${base}-${made}`;
  const subject = subjectOf();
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
  return { name, subject, tenantId: row.tenant_id, accountId: row.account_id };
}

async function approve(who: Made, scopes: string[]): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes)
     VALUES (gen_random_uuid(), $1, now(), $2::text[])`,
    [who.tenantId, scopes]
  );
}

async function rows(who: Made): Promise<{ register: number; account: number; history: number }> {
  const result = await fx.admin.query(
    `SELECT (SELECT count(*)::int FROM portal.tenant_register WHERE tenant_id = $1) AS register,
            (SELECT count(*)::int FROM portal.account WHERE account_id = $2) AS account,
            (SELECT count(*)::int FROM portal.tenant_history WHERE tenant_id = $1) AS history`,
    [who.tenantId, who.accountId]
  );
  return result.rows[0] as { register: number; account: number; history: number };
}

/** What a customer can write in the portal before approval that goes with a lapsed sign-up. */
const OWN_RECORDS = [
  'document_acceptance',
  'moderation_setting',
  'support_access_request',
  'professional_enquiry',
] as const;

/** Signs in as the person who signed up and uses every form that writes here but the request to erase. */
async function usedThePortal(who: Made): Promise<void> {
  const db = new TenantDb(fx.tenant);
  const scope = await db.scopeForSignup(who.subject);
  if (scope?.tenantId !== who.tenantId) throw new Error('the sign-up could not sign in');
  if ((await db.currentDocument(scope, 'terms', new Date())) === null) {
    await owner().publishDocument({
      kind: 'terms',
      title: 'TERMS_TITLE',
      body: 'TERMS_BODY',
      effectiveAt: new Date('2026-01-01T00:00:00Z'),
    });
  }
  const [document] = await db.pendingAcceptances(scope, new Date());
  if (document === undefined) throw new Error('no document to accept');
  await db.acceptDocument(
    scope,
    { kind: document.kind, version: document.version, acceptedBy: who.subject },
    new Date()
  );
  await fx.admin.query(
    `INSERT INTO portal.moderation_setting
       (tenant_id, check_id, enabled, sensitivity, updated_by, updated_at)
     VALUES ($1, $2, true, 'medium', 'user', now())`,
    [who.tenantId, COMMENT_CHECKS[0]]
  );
  await db.requestSupportAccess(scope);
  await db.recordProfessionalEnquiry(scope);
}

/** Asks, as the person who signed up, for everything of theirs to be erased. */
async function askedToBeErased(who: Made): Promise<void> {
  const db = new TenantDb(fx.tenant);
  const scope = await db.scopeForSignup(who.subject);
  if (scope?.tenantId !== who.tenantId) throw new Error('the sign-up could not sign in');
  await db.requestOwnErasure(scope);
}

/** A record that is not the customer's own, so nothing lets the sign-up go. */
async function healthReported(who: Made): Promise<void> {
  await fx.admin.query(
    `INSERT INTO portal.health_reading (tenant_id, health, observed_at)
     VALUES ($1, 'unknown', now())`,
    [who.tenantId]
  );
}

async function ownRecords(who: Made): Promise<[string, boolean][]> {
  const held: [string, boolean][] = [];
  for (const table of OWN_RECORDS) {
    const found = await fx.admin.query(`SELECT 1 FROM portal.${table} WHERE tenant_id = $1`, [
      who.tenantId,
    ]);
    held.push([table, found.rows.length > 0]);
  }
  return held;
}

/** Takes away what an unapproved scenario left, so a later scenario's counts are its own. */
async function discard(who: Made): Promise<void> {
  for (const table of [...OWN_RECORDS, 'tenant_erasure_request', 'health_reading']) {
    await fx.admin.query(`DELETE FROM portal.${table} WHERE tenant_id = $1`, [who.tenantId]);
  }
  await fx.admin.query('DELETE FROM portal.tenant_billing WHERE tenant_id = $1', [who.tenantId]);
  await fx.admin.query('DELETE FROM portal.tenant_history WHERE tenant_id = $1', [who.tenantId]);
  await fx.admin.query('DELETE FROM portal.tenant_register WHERE tenant_id = $1', [who.tenantId]);
  await fx.admin.query('DELETE FROM portal.account WHERE account_id = $1', [who.accountId]);
}

/** Polls until a statement of the expiry function waits on a lock; false if none does in time. */
async function expiryIsWaiting(): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await fx.admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
          AND (query ILIKE '%expire_signups%' OR query ILIKE '%portal.tenant_%')`
    );
    if ((result.rows[0] as { n: number }).n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

interface InFlight {
  commit(): Promise<void>;
}

/** A transaction the expiry has to wait for: it has written but not committed. */
async function inFlight(
  pool: typeof fx.owner,
  role: string,
  statements: string[],
  values: unknown[]
): Promise<InFlight> {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query(`SET LOCAL ROLE ${role}`);
  for (const statement of statements) await client.query(statement, values);
  return {
    async commit() {
      await client.query('COMMIT');
      client.release();
    },
  };
}

const PAYMENT = `INSERT INTO portal.tenant_billing (tenant_id, payment_state) VALUES ($1, 'paid')
                 ON CONFLICT (tenant_id) DO UPDATE SET payment_state = 'paid'`;
const APPROVAL = `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes)
                  VALUES (gen_random_uuid(), $1, now(), ARRAY['setup']::text[])`;

/**
 * Runs the expiry while `blocker` is in flight, commits it once the expiry is seen waiting, and
 * returns the expiry's answer with whether it waited at all.
 */
async function racing(blocker: InFlight): Promise<{
  waited: boolean;
  outcome: { freed: number; heldBack: number } | Error;
}> {
  const expiry = owner().expireSignups([]);
  const settled = expiry.then(
    (value) => value,
    (error: unknown) => error as Error
  );
  const waited = await expiryIsWaiting();
  await blocker.commit();
  return { waited, outcome: await settled };
}

interface Rule {
  readonly rule: string;
  readonly edits: readonly Edit[];
  /** Builds the scenario, runs the expiry, and says whether the harm happened. */
  readonly harm: () => Promise<boolean>;
}

const RULES: Rule[] = [
  {
    rule: 'a sign-up younger than 30 days is kept',
    edits: [[AGE, '(true', 2]],
    harm: async () => {
      const young = await signedUp('young', '29 days 23 hours');
      await owner().expireSignups([]);
      const gone = (await rows(young)).register === 0;
      await discard(young);
      return gone;
    },
  },
  {
    rule: 'a sign-up whose invoice is recorded as paid is kept',
    edits: [
      [PAID_LISTED, 'false', 1],
      [PAID_RECHECK, 'false', 1],
      [MONEY_HELD, 'false', 1],
    ],
    harm: async () => {
      const paid = await signedUp('paid', '45 days');
      await owner().setPaymentState(paid.tenantId, 'paid');
      await owner().expireSignups([]);
      const gone = (await rows(paid)).register === 0;
      await discard(paid);
      return gone;
    },
  },
  {
    rule: 'an unpaid sign-up with an invoice reference recorded is kept past day 30',
    edits: [[MONEY_HELD, "(b.payment_state <> 'unpaid')", 1]],
    harm: async () => {
      const referenced = await signedUp('referenced', '31 days');
      await owner().setBillingReference(referenced.tenantId, 'INV-2026-0042');
      await owner().expireSignups([]);
      const gone = (await rows(referenced)).register === 0;
      await discard(referenced);
      return gone;
    },
  },
  {
    rule: 'an approved sign-up is kept (counted held back when only its foreign key saves it)',
    edits: [
      [APPROVAL_LISTED, 'AND true', 1],
      [APPROVAL_RECHECK, 'OR false', 1],
    ],
    harm: async () => {
      const approved = await signedUp('approved', '45 days');
      await approve(approved, ['setup']);
      const result = await owner().expireSignups([]);
      return (await rows(approved)).register === 0 || result.heldBack > 0;
    },
  },
  {
    rule: 'a departed customer keeps the name (counted held back when only its foreign key saves it)',
    edits: [
      [APPROVAL_LISTED, 'AND true', 1],
      [APPROVAL_RECHECK, 'OR false', 1],
    ],
    harm: async () => {
      const departed = await signedUp('departed', '90 days');
      await approve(departed, ['setup']);
      await approve(departed, ['departure']);
      const result = await owner().expireSignups([]);
      return (await rows(departed)).register === 0 || result.heldBack > 0;
    },
  },
  {
    rule: 'a sign-up that has a place is kept, approved or not (counted held back)',
    edits: [[PLACED_TEST, 'IF false AND', 1]],
    harm: async () => {
      const placed = await signedUp('placed', '45 days');
      await fx.admin.query(
        "UPDATE portal.tenant_register SET ring = 'entry', host = 'edge-one', slot = 4 WHERE tenant_id = $1",
        [placed.tenantId]
      );
      const result = await owner().expireSignups([]);
      const gone = (await rows(placed)).register === 0;
      const counted = result.heldBack === 1 && result.freed === 0;
      await discard(placed);
      return gone || !counted;
    },
  },
  {
    rule: 'a sign-up with only a ring and no host is kept too: each placement column counts',
    edits: [[PLACED_READ, '(r.ring IS NOT NULL AND false OR r.host IS NOT NULL', 1]],
    harm: async () => {
      const ringed = await signedUp('ringed', '45 days');
      await fx.admin.query(
        "UPDATE portal.tenant_register SET ring = 'entry' WHERE tenant_id = $1",
        [ringed.tenantId]
      );
      const result = await owner().expireSignups([]);
      const gone = (await rows(ringed)).register === 0;
      const counted = result.heldBack === 1 && result.freed === 0;
      await discard(ringed);
      return gone || !counted;
    },
  },
  {
    rule: 'a tenant the owner registered by hand, with no sign-up key, is never expired',
    edits: [[SIGNED_UP, 'AND true', 2]],
    harm: async () => {
      made += 1;
      const tenantId = `8a000000-0000-4000-8000-${String(made).padStart(12, '0')}`;
      await owner().registerTenant({
        tenantId,
        zitadelOrgId: `org-by-hand-${made}`,
        kind: 'REAL',
        tenantName: `by-hand-${made}`,
      });
      await fx.admin.query(
        "UPDATE portal.tenant_register SET created_at = now() - interval '400 days' WHERE tenant_id = $1",
        [tenantId]
      );
      await owner().expireSignups([]);
      const result = await fx.admin.query(
        'SELECT count(*)::int AS n FROM portal.tenant_register WHERE tenant_id = $1',
        [tenantId]
      );
      return (result.rows[0] as { n: number }).n === 0;
    },
  },
  {
    rule: 'a sign-up whose account already names a real organisation is held back, not freed',
    edits: [[REAL_ORGANISATION, 'OR false THEN', 1]],
    harm: async () => {
      const organised = await signedUp('organised', '45 days');
      const real = `org-real-${made}`;
      await fx.admin.query(
        'UPDATE portal.tenant_register SET zitadel_org_id = $1 WHERE tenant_id = $2',
        [real, organised.tenantId]
      );
      await fx.admin.query('UPDATE portal.account SET identity_org_id = $1 WHERE account_id = $2', [
        real,
        organised.accountId,
      ]);
      await owner().expireSignups([]);
      const gone = (await rows(organised)).register === 0;
      await discard(organised);
      return gone;
    },
  },
  {
    rule: 'an expired sign-up loses its history with it, or the register row could not go',
    edits: [[HISTORY_DELETE, 'NULL;', 1]],
    harm: async () => {
      const expired = await signedUp('history', '45 days');
      await owner().expireSignups([]);
      const kept = (await rows(expired)).register === 1;
      if (kept) await discard(expired);
      return kept;
    },
  },
  {
    rule: 'an unpaid billing record goes with an expired sign-up',
    edits: [[BILLING_DELETE, 'NULL;', 1]],
    harm: async () => {
      const unpaid = await signedUp('unpaid', '45 days');
      await owner().setPaymentState(unpaid.tenantId, 'unpaid');
      await owner().expireSignups([]);
      const kept = (await rows(unpaid)).register === 1;
      if (kept) await discard(unpaid);
      return kept;
    },
  },
  {
    rule: 'the account goes too, so the same identity can sign up again',
    edits: [
      [
        ACCOUNT_DELETE,
        'DELETE FROM portal.account AS a\n       WHERE false AND a.account_id = v_account',
        1,
      ],
    ],
    harm: async () => {
      const expired = await signedUp('account', '45 days');
      await owner().expireSignups([]);
      const stuck = (await rows(expired)).account === 1;
      if (stuck) await discard(expired);
      return stuck;
    },
  },
  {
    rule: 'one sign-up another record names does not stop the rest being freed',
    edits: [[HELD_CATCH, 'EXCEPTION WHEN division_by_zero THEN', 1]],
    harm: async () => {
      const asked = await signedUp('observed', '45 days');
      await healthReported(asked);
      const other = await signedUp('beside', '45 days');
      let stopped = false;
      try {
        await owner().expireSignups([]);
      } catch {
        stopped = true;
      }
      const left = (await rows(other)).register === 1;
      await discard(asked);
      if (left) await discard(other);
      return stopped || left;
    },
  },
];

describe.each(RULES)('sabotage: expiry, $rule', ({ edits, harm }) => {
  it('holds as committed', async () => {
    expect(await harm()).toBe(false);
  });

  it('with the rule cut out, the harm shows: the expiry test would be red', async () => {
    expect(await expiryMutated(edits, harm)).toBe(true);
  });
});

describe('expiry: what it does', () => {
  it('frees an expired sign-up whole: register row, history and account go, the place is free, and the name and the identity can sign up again', async () => {
    const expired = await signedUp('lapsed', '31 days');
    const before = await rows(expired);
    expect(before.history).toBeGreaterThan(0);
    const unapprovedBefore = await fx.admin.query(
      `SELECT count(*)::int AS n FROM portal.tenant_register r
        WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM portal.approval a WHERE a.tenant_id = r.tenant_id)`
    );
    const result = await owner().expireSignups([]);
    expect(result).toEqual({ freed: 1, heldBack: 0 });
    expect(await rows(expired)).toEqual({ register: 0, account: 0, history: 0 });
    const unapprovedAfter = await fx.admin.query(
      `SELECT count(*)::int AS n FROM portal.tenant_register r
        WHERE r.kind = 'REAL' AND r.tenant_name IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM portal.approval a WHERE a.tenant_id = r.tenant_id)`
    );
    expect((unapprovedAfter.rows[0] as { n: number }).n).toBe(
      (unapprovedBefore.rows[0] as { n: number }).n - 1
    );
    // The same identity, under the same name, is a new sign-up.
    expect(await prospect.signUp(expired.subject, expired.name)).toBe('created');
    expect(await owner().expireSignups([])).toEqual({ freed: 0, heldBack: 0 });
  });

  it('keeps a 29-day sign-up and frees a 30-day one, the same run', async () => {
    const young = await signedUp('almost', '29 days 23 hours');
    const old = await signedUp('exactly', '30 days 1 minute');
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect((await rows(young)).register).toBe(1);
    expect((await rows(old)).register).toBe(0);
    await discard(young);
  });

  it('frees an unpaid sign-up with no invoice and its billing record, and keeps a paid one', async () => {
    const unpaid = await signedUp('unpaid', '60 days');
    await owner().setPaymentState(unpaid.tenantId, 'unpaid');
    const paid = await signedUp('settled', '60 days');
    await owner().setPaymentState(paid.tenantId, 'paid');
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect((await rows(unpaid)).register).toBe(0);
    expect((await rows(paid)).register).toBe(1);
    expect((await owner().billingOf(paid.tenantId))?.paymentState).toBe('paid');
    await discard(paid);
  });

  it('keeps a sign-up past day 30 once its invoice reference is recorded, and frees it once the reference is cleared', async () => {
    const referenced = await signedUp('referenced', '31 days');
    await owner().setBillingReference(referenced.tenantId, 'INV-2026-0042');
    expect(await owner().expireSignups([])).toEqual({ freed: 0, heldBack: 1 });
    expect((await rows(referenced)).register).toBe(1);
    expect((await owner().billingOf(referenced.tenantId))?.billingReference).toBe('INV-2026-0042');
    await owner().setBillingReference(referenced.tenantId, null);
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect((await rows(referenced)).register).toBe(0);
  });

  it('keeps an approved sign-up and a departed customer for good, and reports nothing held back', async () => {
    const approved = await signedUp('keeper', '500 days');
    await approve(approved, ['setup']);
    const departed = await signedUp('gone', '500 days');
    await approve(departed, ['setup']);
    await approve(departed, ['departure']);
    expect(await owner().expireSignups([])).toEqual({ freed: 0, heldBack: 0 });
    expect((await rows(approved)).register).toBe(1);
    expect((await rows(departed)).register).toBe(1);
    await expect(prospect.signUp(subjectOf(), departed.name)).rejects.toThrow();
  });

  it('holds back a sign-up some other record names, with nothing of it undone half-way', async () => {
    const named = await signedUp('named', '60 days');
    await usedThePortal(named);
    const before = [await rows(named), await ownRecords(named)];
    await healthReported(named);
    expect(await owner().expireSignups([])).toEqual({ freed: 0, heldBack: 1 });
    expect([await rows(named), await ownRecords(named)]).toEqual(before);
    await discard(named);
  });

  it('frees a sign-up that used the portal while it waited, with everything it wrote there', async () => {
    const used = await signedUp('used', '31 days');
    await usedThePortal(used);
    expect(await ownRecords(used)).toEqual(OWN_RECORDS.map((table) => [table, true]));
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect(await rows(used)).toEqual({ register: 0, account: 0, history: 0 });
    expect(await ownRecords(used)).toEqual(OWN_RECORDS.map((table) => [table, false]));
  });

  it.each(OWN_RECORDS)(
    'is red without the step for %s: the sign-up is held back for good',
    async (table) => {
      const stuck = await signedUp('stuck', '31 days');
      await usedThePortal(stuck);
      const step = new RegExp(
        `DELETE FROM portal\\.${table} AS \\w WHERE \\w\\.tenant_id = v_tenant;`
      );
      const line = step.exec(EXPIRY_TEXT ?? '')?.[0];
      if (line === undefined) throw new Error(`the expiry has no step for ${table}`);
      const outcome = await expiryMutated([[line, '', 1]], () => owner().expireSignups([]));
      expect(outcome).toEqual({ freed: 0, heldBack: 1 });
      expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    }
  );

  it('lets a sign-up under a request to erase go, and keeps what is owed on record', async () => {
    const asking = await signedUp('asking', '31 days');
    await usedThePortal(asking);
    await askedToBeErased(asking);
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    expect((await rows(asking)).register).toBe(0);
    expect(await owner().listErasureRequests()).toEqual([]);
    const owed = await fx.admin.query('SELECT 1 FROM portal.erasure_owed WHERE signup_key = $1', [
      signupKeyFor(asking.subject),
    ]);
    expect(owed.rows).toHaveLength(1);
    await fx.admin.query('DELETE FROM portal.erasure_owed WHERE signup_key = $1', [
      signupKeyFor(asking.subject),
    ]);
  });

  it('is red if the expiry takes the request too: it leaves the owner’s list with nobody having acted', async () => {
    const asking = await signedUp('asking', '31 days');
    await askedToBeErased(asking);
    const outcome = await expiryMutated(
      [
        [
          HISTORY_DELETE,
          `DELETE FROM portal.tenant_erasure_request AS q WHERE q.tenant_id = v_tenant;\n      ${HISTORY_DELETE}`,
          1,
        ],
      ],
      () => owner().expireSignups([])
    );
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    expect(await owner().listErasureRequests()).toEqual([]);
  });

  it('holds back a sign-up whose account already names a real organisation, and names it in the count', async () => {
    const organised = await signedUp('named', '60 days');
    await fx.admin.query(
      "UPDATE portal.tenant_register SET zitadel_org_id = 'org-made-for-held' WHERE tenant_id = $1",
      [organised.tenantId]
    );
    await fx.admin.query(
      "UPDATE portal.account SET identity_org_id = 'org-made-for-held' WHERE account_id = $1",
      [organised.accountId]
    );
    expect(await owner().expireSignups([])).toEqual({ freed: 0, heldBack: 1 });
    expect((await rows(organised)).register).toBe(1);
    await discard(organised);
  });

  it('is the owner role’s alone, takes the approved list only, and runs as definer with a fixed search path', async () => {
    const roles = await fx.admin.query(
      `SELECT r.rolname, has_function_privilege(r.rolname, 'portal.expire_signups(uuid[])', 'EXECUTE') AS can
         FROM pg_roles r WHERE r.rolname LIKE 'portal\\_%' ESCAPE '\\' AND NOT r.rolcanlogin ORDER BY 1`
    );
    const can = (roles.rows as Array<{ rolname: string; can: boolean }>)
      .filter((row) => row.can)
      .map((row) => row.rolname);
    expect(can).toEqual(['portal_owner']);
    const shape = await fx.admin.query(
      `SELECT pronargs, prosecdef, proconfig FROM pg_proc WHERE oid = 'portal.expire_signups(uuid[])'::regprocedure`
    );
    expect(shape.rows).toEqual([
      { pronargs: 1, prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'] },
    ]);
    const client = await fx.prospect.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE portal_prospect');
      await expect(
        client.query("SELECT * FROM portal.expire_signups('{}'::uuid[])")
      ).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('expiry: the same locks as sign-up, payment and approval', () => {
  it('waits for a sign-up in flight, and runs once it has committed', async () => {
    const old = await signedUp('locked', '45 days');
    const client = await fx.admin.connect();
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0))");
    const run = racing({
      commit: async () => {
        await client.query('COMMIT');
        client.release();
      },
    });
    const { waited, outcome } = await run;
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    expect((await rows(old)).register).toBe(0);
  });

  it('with the sign-up lock cut out, the expiry does not wait for a sign-up: the lock test would be red', async () => {
    await expiryMutated([[SIGNUP_LOCK, 'NULL;', 1]], async () => {
      const old = await signedUp('unlocked', '45 days');
      const client = await fx.admin.connect();
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0))"
      );
      try {
        const result = await Promise.race([
          owner().expireSignups([]),
          new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1500)),
        ]);
        expect(result).not.toBe('waited');
        expect(result).toEqual({ freed: 1, heldBack: 0 });
        expect((await rows(old)).register).toBe(0);
      } finally {
        await client.query('COMMIT');
        client.release();
      }
    });
  });

  it('a payment that is first to a new billing row wins: the sign-up is kept and nothing is counted held back', async () => {
    const racer = await signedUp('pay-new', '45 days');
    const payment = await inFlight(fx.owner, 'portal_owner', [PAYMENT], [racer.tenantId]);
    const { waited, outcome } = await racing(payment);
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 0, heldBack: 0 });
    expect((await rows(racer)).register).toBe(1);
    expect((await owner().billingOf(racer.tenantId))?.paymentState).toBe('paid');
    await discard(racer);
  });

  it('a payment that changes an existing billing row wins: the sign-up is kept, still paid', async () => {
    const racer = await signedUp('pay-old', '45 days');
    await owner().setPaymentState(racer.tenantId, 'unpaid');
    const payment = await inFlight(fx.owner, 'portal_owner', [PAYMENT], [racer.tenantId]);
    const { waited, outcome } = await racing(payment);
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 0, heldBack: 0 });
    expect((await rows(racer)).register).toBe(1);
    expect((await owner().billingOf(racer.tenantId))?.paymentState).toBe('paid');
    await discard(racer);
  });

  it('with the row locks cut out, a payment on an existing billing row is lost: the payment race test would be red', async () => {
    const lost = await expiryMutated(
      [
        [REGISTER_LOCK, ';', 1],
        [BILLING_LOCK, 'NULL;', 1],
      ],
      async () => {
        const racer = await signedUp('pay-lost', '45 days');
        await owner().setPaymentState(racer.tenantId, 'unpaid');
        const payment = await inFlight(fx.owner, 'portal_owner', [PAYMENT], [racer.tenantId]);
        await racing(payment);
        const gone = (await rows(racer)).register === 0;
        if (!gone) await discard(racer);
        return gone;
      }
    );
    expect(lost).toBe(true);
  });

  it('an approval in flight wins: the sign-up is kept and nothing is counted held back', async () => {
    const racer = await signedUp('approving', '45 days');
    const approval = await inFlight(fx.owner, 'portal_owner', [APPROVAL], [racer.tenantId]);
    const { waited, outcome } = await racing(approval);
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 0, heldBack: 0 });
    expect((await rows(racer)).register).toBe(1);
  });
});

/** Polls until the customer's own request to erase waits on a lock; false if it never does. */
async function requestIsWaiting(): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await fx.admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE 'insert into%tenant_erasure_request%'`
    );
    if ((result.rows[0] as { n: number }).n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('expiry: a request to erase in flight', () => {
  it('a request that is first is seen: the old sign-up goes, and what is owed is on record', async () => {
    const asking = await signedUp('ask-first', '45 days');
    const request = await inFlight(
      fx.tenant,
      'portal_tenant',
      [
        "SELECT set_config('portal.tenant_id', $1, true)",
        'INSERT INTO portal.tenant_erasure_request (tenant_id) VALUES ($1)',
      ],
      [asking.tenantId]
    );
    const { waited, outcome } = await racing(request);
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 1, heldBack: 0 });
    const owed = await fx.admin.query(
      'DELETE FROM portal.erasure_owed WHERE signup_key = $1 RETURNING signup_key',
      [signupKeyFor(asking.subject)]
    );
    expect(owed.rows).toHaveLength(1);
  });

  it('an invoice reference in flight wins over a request: the sign-up is held back and nothing is owed', async () => {
    const asking = await signedUp('ask-invoice', '5 days');
    await askedToBeErased(asking);
    const invoice = await inFlight(
      fx.owner,
      'portal_owner',
      [
        `INSERT INTO portal.tenant_billing (tenant_id, payment_state, billing_reference)
         VALUES ($1, 'unpaid', 'INV-0000051')`,
      ],
      [asking.tenantId]
    );
    const { waited, outcome } = await racing(invoice);
    expect(waited).toBe(true);
    expect(outcome).toEqual({ freed: 0, heldBack: 1 });
    expect((await rows(asking)).register).toBe(1);
    expect(await owner().listErasureRequests()).toHaveLength(1);
    await discard(asking);
  });

  it('an expiry that is first wins: the request that waited is refused by name, not lost in silence', async () => {
    const lapsing = await signedUp('ask-late', '45 days');
    const db = new TenantDb(fx.tenant);
    const scope = await db.scopeForSignup(lapsing.subject);
    if (scope === null) throw new Error('the sign-up could not sign in');
    const expiry = await inFlight(
      fx.owner,
      'portal_owner',
      ["SELECT * FROM portal.expire_signups('{}'::uuid[])"],
      []
    );
    const asked = db.requestOwnErasure(scope).then(
      () => undefined,
      (error: unknown) => error
    );
    const waited = await requestIsWaiting();
    await expiry.commit();
    expect(waited).toBe(true);
    expect(await asked).toBeInstanceOf(TenantNotRegisteredError);
    expect((await rows(lapsing)).register).toBe(0);
  });
});

describe('expiry: what turns up after a sign-up was freed', () => {
  it('an approval, a payment and an invoice reference for it are refused by name, never half written', async () => {
    const gone = await signedUp('afterwards', '45 days');
    expect(await owner().expireSignups([])).toEqual({ freed: 1, heldBack: 0 });
    await expect(
      owner().approveAndPlace({
        approvalId: '6b5f2f6e-0d0e-4a64-9c52-5a1c2d3e4f50',
        tenantId: gone.tenantId,
        approvedAt: new Date(),
        scopes: ['setup'],
      })
    ).rejects.toBeInstanceOf(TenantNotRegisteredError);
    await expect(owner().setPaymentState(gone.tenantId, 'paid')).rejects.toBeInstanceOf(
      TenantNotRegisteredError
    );
    await expect(owner().setBillingReference(gone.tenantId, 'INV-1')).rejects.toBeInstanceOf(
      TenantNotRegisteredError
    );
    expect((await rows(gone)).register).toBe(0);
    const left = await fx.admin.query(
      `SELECT (SELECT count(*)::int FROM portal.approval WHERE tenant_id = $1) AS approvals,
              (SELECT count(*)::int FROM portal.tenant_billing WHERE tenant_id = $1) AS billing`,
      [gone.tenantId]
    );
    expect(left.rows[0]).toEqual({ approvals: 0, billing: 0 });
  });

  it('registeredAmong says which of the named tenants the register still holds', async () => {
    const kept = await signedUp('kept', '1 day');
    const lapsed = await signedUp('lapsing', '45 days');
    await owner().expireSignups([]);
    const held = await owner().registeredAmong([kept.tenantId, lapsed.tenantId, 'not-an-id']);
    expect([...held]).toEqual([kept.tenantId]);
    await discard(kept);
  });
});
