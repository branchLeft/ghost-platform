import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DemoRequestExistsError } from '../src/demoRequest.js';
import { TERMINAL_STATES } from '../src/demoStates.js';
import { OwnerDb } from '../src/owner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import {
  account,
  demoEndRequest,
  demoOpenTerm,
  demoExtensionRequest,
  demoRequest,
  demoSlotBinding,
  demoStateEvent,
  demoStopRequest,
  hostnameRegister,
  tenantHistory,
  tenantRegister,
  trialErasureDay,
} from '../src/schema.js';
import { waitForLockWait } from './demoHelpers.js';
import { holdTransaction } from './heldTransaction.js';
import { createFixture, rejection, trialRequest, type Fixture } from './helpers.js';

// A trial's record is erased 30 days after the trial ended, for somebody who did not become a
// customer. Each thing that keeps a record is shown twice: as committed, and with that one rule
// cut out of the function, where the record goes (or is judged when it must not be).

const MIGRATION = readFileSync(
  new URL('../drizzle/0046_trial_record_erasure.sql', import.meta.url),
  'utf8'
);
const FUNCTION_TEXT = /CREATE FUNCTION portal\.erase_ended_trials[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];

type Ended = 'PURGED' | 'FAILED' | 'KILLED' | 'FROZEN' | 'PROMOTED';
const LONG_AGO = '31 days';
const NOTHING = { erased: 0, heldBack: 0 };
const ERASED = { erased: 1, heldBack: 0 };
const HELD_BACK = { erased: 0, heldBack: 1 };

let fx: Fixture;
let owner: OwnerDb;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  // Triggers and foreign keys are off for this cleanup alone, so the order does not matter.
  await fx.admin.query('DELETE FROM portal.trial_erasure_mark');
  await fx.adminDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const table of [
      demoExtensionRequest,
      demoEndRequest,
      demoStopRequest,
      demoOpenTerm,
      demoSlotBinding,
      demoStateEvent,
      demoRequest,
      hostnameRegister,
      tenantHistory,
      tenantRegister,
      account,
      trialErasureDay,
    ]) {
      await tx.delete(table);
    }
  });
});

afterAll(async () => {
  await fx.close();
});

interface Trial {
  readonly demoId: string;
  readonly label: string;
  readonly subject: string;
  readonly address: string;
}

/**
 * A trial that reached `state`, recorded `age` ago, made by the same calls the product makes.
 * Its address is retired and its place cleared, as the end of a trial leaves it, unless asked.
 */
async function trial(
  state: Ended,
  age = LONG_AGO,
  {
    retired = true,
    unbound = state === 'PURGED',
    stopped = false,
    noEndDate = false,
    subject = `subject-${randomUUID()}`,
  }: {
    retired?: boolean;
    unbound?: boolean;
    stopped?: boolean;
    noEndDate?: boolean;
    subject?: string;
  } = {}
): Promise<Trial> {
  // Not an address on `.invalid`: that reserved class may ask again as soon as a trial is purged.
  const request = { ...trialRequest(subject), verifiedAddress: `${randomUUID()}@example.test` };
  const { demoId } = await prospect.submit(request);
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const label = await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.bindSlot(demoId, 0);
  if (state !== 'FAILED') await provisioner.transition(demoId, 'LIVE');
  if (noEndDate) await owner.giveNoEndDate(demoId);
  if (stopped) await owner.requestDemoStop(demoId);
  if (state === 'PURGED') await provisioner.transition(demoId, 'EXPIRING');
  if (state === 'PROMOTED') await provisioner.transition(demoId, 'PROMOTING');
  await provisioner.transition(demoId, state);
  if (retired) await provisioner.retireHostname(label);
  if (unbound) await provisioner.unbindSlot(demoId);
  await fx.adminDb
    .update(demoStateEvent)
    .set({ recordedAt: sql`now() - ${age}::interval` })
    .where(and(eq(demoStateEvent.demoId, demoId), eq(demoStateEvent.toState, state)));
  return { demoId, label, subject, address: request.verifiedAddress };
}

/** What is still on record of a trial, table by table; an empty list when it is all gone. */
async function recordOf(demoId: string): Promise<string[]> {
  const held: string[] = [];
  for (const [name, table] of [
    ['request', demoRequest],
    ['extension', demoExtensionRequest],
    ['end', demoEndRequest],
    ['stop', demoStopRequest],
    ['open term', demoOpenTerm],
    ['place', demoSlotBinding],
    ['history', demoStateEvent],
  ] as const) {
    const rows = await fx.adminDb
      .select({ demoId: table.demoId })
      .from(table)
      .where(eq(table.demoId, demoId));
    if (rows.length > 0) held.push(name);
  }
  return held;
}

const keyOf = (subject: string): string =>
  createHash('sha256').update(subject, 'utf8').digest('hex');

/** Runs `work` with the function changed once from `from` to `to`, then puts the committed one back. */
async function mutated<T>(from: string, to: string, work: () => Promise<T>): Promise<T> {
  if (FUNCTION_TEXT === undefined) throw new Error('the migration holds no erasure function');
  if (FUNCTION_TEXT.split(from).length !== 2) {
    throw new Error('the target must occur exactly once in the erasure function');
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

describe('the record of a trial that ended 30 days ago', () => {
  it.each(['PURGED', 'FAILED', 'KILLED'] as const)(
    'goes with all that hangs from it when the trial is %s, and its address is never given again',
    async (state) => {
      const { demoId, label } = await trial(state);
      await fx.adminDb.insert(demoExtensionRequest).values({
        demoId,
        stillEvaluating: 'STILL_EVALUATING',
        audienceSize: 'small',
        chargesReaders: false,
        moveWhen: 'soon',
        consentWording: 'CONSENT_CONTACT_WORDING',
      });
      await fx.adminDb.insert(demoEndRequest).values({ demoId });
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
      expect(await recordOf(demoId)).toEqual([]);
      const [kept] = await fx.adminDb
        .select()
        .from(hostnameRegister)
        .where(eq(hostnameRegister.label, label));
      expect(kept?.demoId).toBe(demoId);
      expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    }
  );

  it('refuses the erased address a second trial, and keeps only a keyed mark of it', async () => {
    const { address } = await trial('PURGED');
    const again = { ...trialRequest('subject-again'), verifiedAddress: address };
    await rejection(prospect.submit(again));
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    await rejection(prospect.submit(again));
    const own = await fx.admin.query<{ mark: string }>(
      'SELECT mark FROM portal.trial_erasure_mark WHERE mark = portal.trial_address_mark($1)',
      [address]
    );
    expect(own.rows).toHaveLength(1);
    expect(own.rows[0]?.mark).toMatch(/^[0-9a-f]{64}$/);
    expect(own.rows[0]?.mark).not.toBe(keyOf(address));
    expect(own.rows[0]?.mark).not.toContain(address);
  });

  it('a trial the owner stopped goes with its stop request', async () => {
    const { demoId } = await trial('KILLED', LONG_AGO, { stopped: true });
    expect(await recordOf(demoId)).toContain('stop');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    expect(await recordOf(demoId)).toEqual([]);
  });

  it('a trial with no end date that the owner stopped goes with that record', async () => {
    const { demoId } = await trial('KILLED', LONG_AGO, { stopped: true, noEndDate: true });
    expect(await recordOf(demoId)).toContain('open term');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    expect(await recordOf(demoId)).toEqual([]);
  });

  it('a trial the owner stopped is held back when its stop request is not removed', async () => {
    await mutated(
      'DELETE FROM portal.demo_stop_request AS x WHERE x.demo_id = v_demo;',
      'NULL;',
      async () => {
        await trial('KILLED', LONG_AGO, { stopped: true });
        expect(await owner.eraseEndedTrials()).toEqual(HELD_BACK);
      }
    );
  });

  it('a FAILED trial is erased, and its address may ask again at once', async () => {
    const { address } = await trial('FAILED');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    await prospect.submit({ ...trialRequest('subject-after-failure'), verifiedAddress: address });
    const marks = await fx.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM portal.trial_erasure_mark WHERE mark = portal.trial_address_mark($1)',
      [address]
    );
    expect(marks.rows[0]?.n).toBe(0);
  });

  it('a FAILED trial that is erased is not refused a second trial when the rule is cut out', async () => {
    const { address } = await trial('FAILED');
    await mutated('IF v_claim_open THEN', 'IF true THEN', async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
      const error = await rejection(
        prospect.submit({ ...trialRequest('subject-cut-out'), verifiedAddress: address })
      );
      expect(error).toBeInstanceOf(DemoRequestExistsError);
    });
  });

  it('the trigger refuses an erased address a second trial; with the trigger dropped it is accepted', async () => {
    const { address } = await trial('PURGED');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    const again = { ...trialRequest('subject-again-named'), verifiedAddress: address };
    expect(await rejection(prospect.submit(again))).toBeInstanceOf(DemoRequestExistsError);
    const createTrigger = /CREATE TRIGGER demo_request_erased_mark[\s\S]*?;/.exec(MIGRATION)?.[0];
    if (createTrigger === undefined) throw new Error('the migration holds no trigger');
    await fx.admin.query('DROP TRIGGER demo_request_erased_mark ON portal.demo_request');
    try {
      await prospect.submit(again);
    } finally {
      await fx.admin.query(createTrigger);
    }
  });

  it('goes when the end of the trial cleared its place but could not record that', async () => {
    const { demoId } = await trial('PURGED', LONG_AGO, { unbound: false });
    expect(await recordOf(demoId)).toContain('place');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    expect(await recordOf(demoId)).toEqual([]);
  });

  it('takes one record and leaves the others as they are', async () => {
    const old = await trial('PURGED');
    const recent = await trial('PURGED', '2 days');
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    expect(await recordOf(old.demoId)).toEqual([]);
    expect(await recordOf(recent.demoId)).toEqual(['request', 'history']);
  });
});

describe('what keeps a record, as committed and with its rule cut out', () => {
  const kept = async (demoId: string): Promise<void> => {
    expect(await recordOf(demoId)).toContain('request');
  };

  it('the 30 days', async () => {
    const { demoId } = await trial('PURGED', '29 days 23 hours');
    expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    await kept(demoId);
    await mutated("interval '30 days'", "interval '29 days'", async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    });
  });

  it('every state with no way out is erased, or is one of the two left alone', () => {
    const list = /ended constant text\[\] := ARRAY\[(.*?)\];/.exec(MIGRATION)?.[1] ?? '';
    const erased = [...list.matchAll(/'([A-Z]+)'/g)].map((found) => found[1]);
    expect([...erased, 'FROZEN', 'PROMOTED'].sort()).toEqual([...TERMINAL_STATES].sort());
  });

  it.each(['FROZEN', 'PROMOTED'] as const)('a trial that is %s', async (state) => {
    const { demoId } = await trial(state, '400 days');
    expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    await kept(demoId);
    await mutated("ARRAY['PURGED', ", `ARRAY['PURGED', '${state}', `, async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    });
  });

  it('a wait for a place, however long', async () => {
    const { demoId } = await prospect.submit(trialRequest('subject-waiting'));
    await provisioner.beginDemo(demoId);
    await provisioner.transition(demoId, 'WAITING');
    await fx.adminDb
      .update(demoStateEvent)
      .set({ recordedAt: sql`now() - interval '400 days'` })
      .where(eq(demoStateEvent.demoId, demoId));
    expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    await kept(demoId);
    await mutated("ARRAY['PURGED', ", "ARRAY['PURGED', 'WAITING', ", async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    });
  });

  it('a register row that names the trial', async () => {
    const { demoId } = await trial('PURGED');
    await fx.adminDb.transaction(async (tx) => {
      const [made] = await tx
        .insert(account)
        .values({ identityOrgId: 'org-moved' })
        .returning({ accountId: account.accountId });
      await tx.execute(sql`
        INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, tenant_name, account_id, demo_id)
        VALUES (gen_random_uuid(), 'org-moved', 'REAL', 'moved-site', ${made!.accountId}, ${demoId})`);
    });
    expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    await kept(demoId);
    // With the rule cut out the foreign key still keeps it, and it is counted as held back.
    const rule =
      'AND NOT EXISTS (SELECT 1 FROM portal.tenant_register AS t WHERE t.demo_id = r.demo_id)';
    await mutated(rule, '', async () => {
      expect(await owner.eraseEndedTrials()).toEqual(HELD_BACK);
    });
    await kept(demoId);
  });

  it('an account of the same person, approved or not, until the account is gone', async () => {
    const { demoId, subject } = await trial('PURGED');
    await prospect.signUp(subject, 'later-site');
    expect(await owner.eraseEndedTrials()).toEqual(NOTHING);
    await kept(demoId);
    const rule = "a.signup_key = encode(sha256(convert_to(r.verified_subject, 'UTF8')), 'hex')";
    await mutated(rule, 'false', async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    });
  });

  it('nothing any more, once an abandoned sign-up of the same person was let go', async () => {
    const { demoId, subject } = await trial('PURGED');
    await prospect.signUp(subject, 'abandoned-site');
    await fx.admin.query(
      `UPDATE portal.tenant_register SET created_at = now() - interval '31 days'
        WHERE tenant_name = 'abandoned-site'`
    );
    expect((await owner.expireSignups([])).freed).toBe(1);
    expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    expect(await recordOf(demoId)).toEqual([]);
  });

  it('a site address that is not retired', async () => {
    const { demoId } = await trial('KILLED', LONG_AGO, { retired: false });
    expect(await owner.eraseEndedTrials()).toEqual(HELD_BACK);
    expect(await recordOf(demoId)).toEqual(['request', 'place', 'history']);
    await mutated('WHERE h.demo_id = v_demo', 'WHERE false', async () => {
      expect(await owner.eraseEndedTrials()).toEqual(ERASED);
    });
  });

  it('any other record that names the trial, and then nothing of it is taken', async () => {
    const { demoId } = await trial('PURGED');
    await fx.adminDb.insert(demoEndRequest).values({ demoId });
    await fx.admin.query(
      'CREATE TABLE portal.later_record (demo_id uuid REFERENCES portal.demo_request (demo_id))'
    );
    try {
      await fx.admin.query('INSERT INTO portal.later_record VALUES ($1)', [demoId]);
      expect(await owner.eraseEndedTrials()).toEqual(HELD_BACK);
      expect(await recordOf(demoId)).toEqual(['request', 'end', 'history']);
    } finally {
      await fx.admin.query('DROP TABLE portal.later_record');
    }
  });

  it('a sign-up being made at the same moment', async () => {
    const meanwhile = async (subject: string) => {
      const signingUp = await holdTransaction(fx.adminDb, async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0))`
        );
        const signupKey = keyOf(subject);
        await tx.insert(account).values({ identityOrgId: `pending:${signupKey}`, signupKey });
      });
      const run = owner.eraseEndedTrials();
      await waitForLockWait(fx.adminDb);
      await signingUp.end('commit');
      return run;
    };
    const first = await trial('PURGED');
    expect(await meanwhile(first.subject)).toEqual(NOTHING);
    await kept(first.demoId);
    const second = await trial('PURGED');
    const lock = "PERFORM pg_advisory_xact_lock(hashtextextended('portal.accept_signup', 0));";
    await mutated(lock, 'NULL;', async () => {
      expect(await meanwhile(second.subject)).toEqual(ERASED);
    });
  });
});

describe('the coded mark of an erased address', () => {
  const newMark = (): string => createHash('sha256').update(randomUUID(), 'utf8').digest('hex');
  const markAged = async (mark: string, age: string): Promise<void> => {
    await fx.admin.query(
      'INSERT INTO portal.trial_erasure_mark (mark, erased_at) VALUES ($1, now() - $2::interval)',
      [mark, age]
    );
  };
  const present = async (mark: string): Promise<boolean> => {
    const rows = await fx.admin.query('SELECT 1 FROM portal.trial_erasure_mark WHERE mark = $1', [
      mark,
    ]);
    return rows.rows.length === 1;
  };

  it('is kept for two years, just inside the term, and goes just past it', async () => {
    const inside = newMark();
    const past = newMark();
    await markAged(inside, '729 days');
    await markAged(past, '731 days');
    await owner.eraseEndedTrials();
    expect(await present(inside)).toBe(true);
    expect(await present(past)).toBe(false);
  });

  it('is not deleted when the rule that deletes it is cut out', async () => {
    const past = newMark();
    await markAged(past, '731 days');
    await mutated(
      'DELETE FROM portal.trial_erasure_mark AS m WHERE m.erased_at <= now() - mark_retention;',
      'NULL;',
      async () => {
        await owner.eraseEndedTrials();
        expect(await present(past)).toBe(true);
      }
    );
  });
});

describe('what the owner reads', () => {
  it('nothing before the first run, then the sum of the erased and the latest held back', async () => {
    expect(await owner.trialErasures()).toEqual({ erased: 0, heldBack: 0, ranAt: null });
    await trial('PURGED');
    const stuck = await trial('KILLED', LONG_AGO, { retired: false });
    expect(await owner.eraseEndedTrials()).toEqual({ erased: 1, heldBack: 1 });
    await trial('FAILED');
    expect(await owner.eraseEndedTrials()).toEqual({ erased: 1, heldBack: 1 });
    const { ranAt, ...counts } = await owner.trialErasures();
    expect(counts).toEqual({ erased: 2, heldBack: 1 });
    expect(Math.abs(Date.now() - (ranAt?.getTime() ?? 0))).toBeLessThan(60_000);
    await provisioner.retireHostname(stuck.label);
    await owner.eraseEndedTrials();
    expect(await owner.trialErasures()).toMatchObject({ erased: 3, heldBack: 0 });
  });

  it('no other login may erase, and the owner cannot write the counts', async () => {
    const { demoId } = await trial('PURGED');
    for (const pool of [fx.prospect, fx.provisioner, fx.tenant, fx.controller]) {
      await expect(pool.query('SELECT * FROM portal.erase_ended_trials()')).rejects.toThrow(
        /permission denied/
      );
    }
    await expect(
      owner.run((tx) => tx.execute(sql`DELETE FROM portal.trial_erasure_day`))
    ).rejects.toThrow();
    expect(await recordOf(demoId)).toContain('request');
  });
});
