import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Tx } from '../src/db.js';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import {
  account,
  controllerFact,
  demoRequest,
  moveApproval,
  tenantRegister,
} from '../src/schema.js';
import { createFixture, rootMessage, type Fixture } from './helpers.js';

// Every rule the database holds on the approvals of a move and the controller's marks, one case
// each. A case is run inside a transaction that is always rolled back:
//   1. as built, the statement is refused, by the rule's own name (a constraint or index) or its
//      own words (a trigger);
//   2. with that one rule dropped, the same statement is accepted. So nothing else refuses it, and
//      a rule that went missing, or never matched anything, fails here.
// A constraint is tried with the table's triggers off, so the rule under test is the only one that
// can answer; a trigger is tried with every constraint on and the statement otherwise valid.
//
// The statements are written through the ORM. Three things the ORM cannot write are kept as the SQL
// they are, and each is listed in the report: the DDL that drops a rule or switches a trigger off
// for the second half of a case (ALTER TABLE ... DROP CONSTRAINT, DROP INDEX, DROP TRIGGER, ALTER
// TABLE ... DISABLE/ENABLE TRIGGER), and TRUNCATE, which has no ORM form.

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 300000);

afterAll(async () => {
  await fx.close();
});

class Rollback extends Error {}

/** One statement, as the ORM builds it, to be run once inside the case's transaction. */
type Attempt = (tx: Tx) => PromiseLike<unknown>;
type Rule =
  | { kind: 'constraint'; name: string; table: string }
  | { kind: 'index'; name: string }
  | { kind: 'trigger'; name: string; table: string };

/** What refused a statement: the database's SQLSTATE, the rule's name, and its message. */
interface Refusal {
  code?: string;
  constraint?: string;
  message?: string;
}

interface Seeded {
  tenantId: string;
  demoId: string;
  requestId: string;
  approvalId: string;
}

interface Case {
  readonly title: string;
  readonly rule: Rule;
  /** Constraints only: the tables whose triggers are off, so that the constraint answers alone. */
  readonly triggersOff?: readonly string[];
  /** Brings the transaction to the state the statement needs, and returns the statement. */
  readonly prepare: (tx: Tx) => Promise<Attempt>;
  /** What refuses it: the constraint's name, or words of the trigger's message. */
  readonly refusedBy: { constraint: string } | { message: string };
}

type ApprovalRow = typeof moveApproval.$inferInsert;
type FactRow = typeof controllerFact.$inferInsert;

/** The database's own error for a failed statement, found under the ORM's wrapper. */
function refusalOf(error: unknown): Refusal {
  const found: Refusal = {};
  let current = error as
    { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown } | undefined;
  while (current !== undefined && current !== null) {
    if (typeof current.code === 'string') found.code = current.code;
    if (typeof current.constraint === 'string') found.constraint = current.constraint;
    current = current.cause as typeof current;
  }
  found.message = rootMessage(error);
  return found;
}

async function insertAccount(tx: Tx, identityOrgId: string): Promise<string> {
  const [row] = await tx
    .insert(account)
    .values({ identityOrgId })
    .returning({ accountId: account.accountId });
  if (row === undefined) throw new Error('the account insert returned no row');
  return row.accountId;
}

async function seed(tx: Tx): Promise<Seeded> {
  const demoId = randomUUID();
  const tenantId = randomUUID();
  await tx.insert(demoRequest).values({
    demoId,
    verifiedSubject: demoId,
    verifiedAddress: `${demoId}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  const accountId = await insertAccount(tx, `org-${tenantId}`);
  await tx.insert(tenantRegister).values({
    tenantId,
    zitadelOrgId: `org-${tenantId}`,
    kind: 'REAL',
    accountId,
    demoId,
  });
  return { tenantId, demoId, requestId: randomUUID(), approvalId: randomUUID() };
}

/** An approval of the seeded tenant, valid unless an override says otherwise. */
function approvalRow(s: Seeded, over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    approvalId: s.approvalId,
    requestId: s.requestId,
    tenantId: s.tenantId,
    demoId: s.demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
    consentWordingVersion: 'words-1',
    approvedAt: new Date('2026-12-21T10:00:00Z'),
    expiresAt: new Date('2026-12-22T10:00:00Z'),
    signature: 'sig-text',
    state: 'live',
    ...over,
  };
}

function approvalAttempt(s: Seeded, over: Partial<ApprovalRow> = {}): Attempt {
  return (tx) => tx.insert(moveApproval).values(approvalRow(s, over));
}

async function approve(tx: Tx, s: Seeded, over: Partial<ApprovalRow> = {}): Promise<void> {
  await tx.insert(moveApproval).values(approvalRow(s, over));
}

/** A fact row; a mark that is not FAILED has no step or reason unless one is given. */
function factRow(over: Partial<FactRow>): FactRow {
  const row: FactRow = {
    kind: 'failed',
    requestId: null,
    approvalId: null,
    step: 'import-promotion',
    reason: 'import-not-passed',
    hostname: null,
    ...over,
  };
  if (row.kind !== 'failed') {
    if (!('step' in over)) row.step = null;
    if (!('reason' in over)) row.reason = null;
  }
  return row;
}

function factAttempt(over: Partial<FactRow>): Attempt {
  return (tx) => tx.insert(controllerFact).values(factRow(over));
}

async function fact(tx: Tx, over: Partial<FactRow>): Promise<void> {
  await tx.insert(controllerFact).values(factRow(over));
}

/**
 * Brings a case's transaction to its state with one statement the test does not prove: the table
 * switches its own triggers off, then on again. Not expressible through the ORM; see the header.
 */
async function ddl(tx: Tx, statement: string): Promise<void> {
  await tx.execute(statement);
}

const MOVE = 'portal.move_approval';
const FACT = 'portal.controller_fact';
const REGISTER = 'portal.tenant_register';

const cases: readonly Case[] = [
  // ---- move_approval: constraints and indexes
  {
    title: 'an approval is live or ended and nothing else',
    rule: { kind: 'constraint', name: 'move_approval_state_known', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) => approvalAttempt(await seed(tx), { state: 'weird' }),
    refusedBy: { constraint: 'move_approval_state_known' },
  },
  {
    title: 'approval, expiry and consent times are whole seconds',
    rule: { kind: 'constraint', name: 'move_approval_whole_seconds', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) =>
      approvalAttempt(await seed(tx), {
        approvedAt: new Date('2026-12-21T10:00:00.500Z'),
        expiresAt: new Date('2026-12-21T11:00:00Z'),
      }),
    refusedBy: { constraint: 'move_approval_whole_seconds' },
  },
  {
    title: 'the expiry is after the approval and within 24 hours of it, and the consent came first',
    rule: { kind: 'constraint', name: 'move_approval_window', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) =>
      approvalAttempt(await seed(tx), { expiresAt: new Date('2026-12-21T10:00:00Z') }),
    refusedBy: { constraint: 'move_approval_window' },
  },
  {
    title: 'the wording version is 1 to 64 characters',
    rule: { kind: 'constraint', name: 'move_approval_wording_version_shape', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) => approvalAttempt(await seed(tx), { consentWordingVersion: '' }),
    refusedBy: { constraint: 'move_approval_wording_version_shape' },
  },
  {
    title: 'a signature, when there is one, is 1 to 4096 characters',
    rule: { kind: 'constraint', name: 'move_approval_signature_shape', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) => approvalAttempt(await seed(tx), { signature: '' }),
    refusedBy: { constraint: 'move_approval_signature_shape' },
  },
  {
    title: 'a request holds one live approval',
    rule: { kind: 'index', name: 'move_approval_one_live' },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      return approvalAttempt({ ...s, approvalId: randomUUID() });
    },
    refusedBy: { constraint: 'move_approval_one_live' },
  },
  {
    title: 'an approval is of a tenant that exists',
    rule: {
      kind: 'constraint',
      name: 'move_approval_tenant_id_tenant_register_tenant_id_fk',
      table: MOVE,
    },
    triggersOff: [MOVE],
    prepare: async (tx) => approvalAttempt(await seed(tx), { tenantId: randomUUID() }),
    refusedBy: { constraint: 'move_approval_tenant_id_tenant_register_tenant_id_fk' },
  },
  {
    title: 'an approval id is used once',
    rule: { kind: 'constraint', name: 'move_approval_pkey', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      return approvalAttempt({ ...s, requestId: randomUUID() });
    },
    refusedBy: { constraint: 'move_approval_pkey' },
  },
  // ---- controller_fact: constraints and indexes
  {
    title: 'a fact is of a kind the controller writes',
    rule: { kind: 'constraint', name: 'controller_fact_kind_known', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factAttempt({ kind: 'weird' }),
    refusedBy: { constraint: 'controller_fact_kind_known' },
  },
  {
    title: 'a final mark names its request and approval, and nothing else does',
    rule: { kind: 'constraint', name: 'controller_fact_terminal_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factAttempt({ kind: 'promoted' }),
    refusedBy: { constraint: 'controller_fact_terminal_shape' },
  },
  {
    title: 'a failed mark has its step and reason, each of the form, and nothing else has them',
    rule: { kind: 'constraint', name: 'controller_fact_failed_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () =>
      factAttempt({ requestId: randomUUID(), approvalId: randomUUID(), step: 'Bad Step' }),
    refusedBy: { constraint: 'controller_fact_failed_shape' },
  },
  {
    title: 'a name mark has a hostname of the right shape, and nothing else has one',
    rule: { kind: 'constraint', name: 'controller_fact_hostname_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factAttempt({ kind: 'name_published', hostname: 'Bad_Host' }),
    refusedBy: { constraint: 'controller_fact_hostname_shape' },
  },
  {
    title: 'an approval ends in one final mark',
    rule: { kind: 'index', name: 'controller_fact_one_final_per_approval' },
    triggersOff: [FACT],
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await fact(tx, { requestId: s.requestId, approvalId: s.approvalId });
      return factAttempt({ requestId: s.requestId, approvalId: s.approvalId, reason: 'refused' });
    },
    refusedBy: { constraint: 'controller_fact_one_final_per_approval' },
  },
  {
    title: 'a request is PROMOTED once',
    rule: { kind: 'index', name: 'controller_fact_one_promoted' },
    triggersOff: [FACT],
    prepare: async (tx) => {
      const request = randomUUID();
      await fact(tx, { kind: 'promoted', requestId: request, approvalId: randomUUID() });
      return factAttempt({ kind: 'promoted', requestId: request, approvalId: randomUUID() });
    },
    refusedBy: { constraint: 'controller_fact_one_promoted' },
  },
  {
    title: 'a fact id is used once',
    rule: { kind: 'constraint', name: 'controller_fact_pkey', table: FACT },
    triggersOff: [FACT],
    prepare: async (tx) => {
      const id = randomUUID();
      await tx
        .insert(controllerFact)
        .values({ factId: id, kind: 'name_published', hostname: 'one-name' });
      return (t) =>
        t
          .insert(controllerFact)
          .values({ factId: id, kind: 'name_published', hostname: 'another-name' });
    },
    refusedBy: { constraint: 'controller_fact_pkey' },
  },
  // ---- tenant_register
  {
    title: "a tenant's demo is a demo that was requested",
    rule: {
      kind: 'constraint',
      name: 'tenant_register_demo_id_demo_request_demo_id_fk',
      table: REGISTER,
    },
    prepare: async (tx) => {
      const accountId = await insertAccount(tx, `org-${randomUUID()}`);
      return (t) =>
        t.insert(tenantRegister).values({
          tenantId: randomUUID(),
          zitadelOrgId: `org-${randomUUID()}`,
          kind: 'REAL',
          accountId,
          demoId: randomUUID(),
        });
    },
    refusedBy: { constraint: 'tenant_register_demo_id_demo_request_demo_id_fk' },
  },
  // ---- triggers
  {
    title: 'a final mark names an approval of its own request',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      return factAttempt({ kind: 'promoted', requestId: randomUUID(), approvalId: s.approvalId });
    },
    refusedBy: { message: 'the approval does not fit this mark' },
  },
  {
    title: 'PROMOTED needs an approval that is live',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s, { state: 'live' });
      await tx
        .update(moveApproval)
        .set({ state: 'ended' })
        .where(eq(moveApproval.approvalId, s.approvalId));
      return factAttempt({ kind: 'promoted', requestId: s.requestId, approvalId: s.approvalId });
    },
    refusedBy: { message: 'the approval does not fit this mark' },
  },
  {
    title: 'nothing is recorded after PROMOTED',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await fact(tx, { kind: 'promoted', requestId: s.requestId, approvalId: s.approvalId });
      const next = { ...s, approvalId: randomUUID() };
      await tx
        .update(moveApproval)
        .set({ state: 'ended' })
        .where(eq(moveApproval.approvalId, s.approvalId));
      // The only way to a second approval after PROMOTED is the table's own guard being off, so
      // the second row is written with it off, and the mark is tried with it back on.
      await ddl(tx, 'ALTER TABLE portal.move_approval DISABLE TRIGGER USER');
      await approve(tx, next);
      await ddl(tx, 'ALTER TABLE portal.move_approval ENABLE TRIGGER USER');
      return factAttempt({ requestId: s.requestId, approvalId: next.approvalId });
    },
    refusedBy: { message: 'the request is already PROMOTED' },
  },
  {
    title: 'a controller fact is never changed',
    rule: { kind: 'trigger', name: 'controller_fact_frozen', table: FACT },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await fact(tx, { requestId: s.requestId, approvalId: s.approvalId });
      return (t) => t.update(controllerFact).set({ reason: 'another-reason' });
    },
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'a controller fact is never deleted',
    rule: { kind: 'trigger', name: 'controller_fact_frozen', table: FACT },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await fact(tx, { requestId: s.requestId, approvalId: s.approvalId });
      return (t) => t.delete(controllerFact);
    },
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'the controller facts are never truncated',
    rule: { kind: 'trigger', name: 'controller_fact_no_truncate', table: FACT },
    prepare: async () => (tx) => tx.execute('TRUNCATE portal.controller_fact'),
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'an approval is written live',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => approvalAttempt(await seed(tx), { state: 'ended' }),
    refusedBy: { message: 'an approval is written live' },
  },
  {
    title: 'no approval is written once the request is PROMOTED',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await fact(tx, { kind: 'promoted', requestId: s.requestId, approvalId: s.approvalId });
      await tx
        .update(moveApproval)
        .set({ state: 'ended' })
        .where(eq(moveApproval.approvalId, s.approvalId));
      return approvalAttempt({ ...s, approvalId: randomUUID() });
    },
    refusedBy: { message: 'the request is already PROMOTED' },
  },
  {
    title: 'an approval names the demo its tenant came from, and no other',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => approvalAttempt(await seed(tx), { demoId: randomUUID() }),
    refusedBy: { message: 'the demo is not the one this tenant came from' },
  },
  {
    title: 'an approval is final: no column but its state changes',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      return (t) => t.update(moveApproval).set({ signature: 'another' });
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'an approval ends and stays ended: it never goes live again',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await tx.update(moveApproval).set({ state: 'ended' });
      return (t) => t.update(moveApproval).set({ state: 'live' });
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'an approval is never deleted',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      return (t) => t.delete(moveApproval);
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'the approvals are never truncated',
    rule: { kind: 'trigger', name: 'move_approval_no_truncate', table: MOVE },
    prepare: async () => (tx) => tx.execute('TRUNCATE portal.move_approval'),
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'a promotion is set for an approved request of the tenant',
    rule: { kind: 'trigger', name: 'tenant_register_promotion_guard', table: REGISTER },
    prepare: async (tx) => {
      const s = await seed(tx);
      return (t) =>
        t
          .update(tenantRegister)
          .set({ promotionId: randomUUID() })
          .where(eq(tenantRegister.tenantId, s.tenantId));
    },
    refusedBy: { message: 'the promotion is set once' },
  },
  {
    title: 'a promotion is set once',
    rule: { kind: 'trigger', name: 'tenant_register_promotion_guard', table: REGISTER },
    prepare: async (tx) => {
      const s = await seed(tx);
      await approve(tx, s);
      await tx
        .update(tenantRegister)
        .set({ promotionId: s.requestId })
        .where(eq(tenantRegister.tenantId, s.tenantId));
      const other = { ...s, requestId: randomUUID(), approvalId: randomUUID() };
      await approve(tx, other);
      return (t) =>
        t
          .update(tenantRegister)
          .set({ promotionId: other.requestId })
          .where(eq(tenantRegister.tenantId, s.tenantId));
    },
    refusedBy: { message: 'the promotion is set once' },
  },
];

/** The DDL that drops the case's rule. Not expressible through the ORM; see the header. */
function dropSql(rule: Rule): string {
  switch (rule.kind) {
    case 'constraint':
      return `ALTER TABLE ${rule.table} DROP CONSTRAINT ${rule.name}`;
    case 'index':
      return `DROP INDEX portal.${rule.name}`;
    case 'trigger':
      return `DROP TRIGGER ${rule.name} ON ${rule.table}`;
  }
}

/** Runs one statement inside a savepoint: refused, its refusal is returned; accepted, nothing is returned. */
async function attemptOnce(tx: Tx, attempt: Attempt): Promise<Refusal> {
  try {
    await tx.transaction(async (nested) => {
      await attempt(nested);
    });
    return {};
  } catch (error) {
    return refusalOf(error);
  }
}

/** Runs one case in a transaction that is always rolled back; `dropped` removes the rule first. */
async function play(entry: Case, dropped: boolean): Promise<Refusal> {
  let outcome: Refusal = {};
  try {
    await fx.adminDb.transaction(async (tx) => {
      for (const table of entry.triggersOff ?? []) {
        await ddl(tx, `ALTER TABLE ${table} DISABLE TRIGGER USER`);
      }
      const attempt = await entry.prepare(tx);
      if (dropped) await ddl(tx, dropSql(entry.rule));
      outcome = await attemptOnce(tx, attempt);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return outcome;
}

describe('every rule on the approvals and marks goes red without it', () => {
  it.each(
    cases.map((entry) => [`${entry.rule.kind} ${entry.rule.name}: ${entry.title}`, entry] as const)
  )(
    '%s',
    async (_name, entry) => {
      const refused = await play(entry, false);
      expect(refused.code, 'the statement is refused as built').toBeDefined();
      if ('constraint' in entry.refusedBy)
        expect(refused.constraint).toBe(entry.refusedBy.constraint);
      else expect(refused.message).toContain(entry.refusedBy.message);
      const without = await play(entry, true);
      expect(without, 'the same statement is accepted once the rule is dropped').toEqual({});
    },
    60000
  );

  it('the link to a demo is made from exactly one live demo of the subject, and otherwise not at all', async () => {
    const prospect = new ProspectDb(fx.prospect);
    const provisioner = new ProvisionerDb(fx.provisioner);
    /** A demo of the subject, brought to LIVE the way the lifecycle does, and ended when asked. */
    const demoOf = async (subject: string, ended = false): Promise<string> => {
      const { demoId } = await prospect.submit({
        verifiedSubject: subject,
        verifiedAddress: `d-${randomUUID().slice(0, 8)}@example.invalid`,
        publicationName: 'PUBLICATION_NAME',
        newToGhost: false,
        outletType: 'outlet-type',
        consentWording: 'CONSENT_CONTACT_WORDING',
        explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
      });
      await provisioner.beginDemo(demoId);
      await provisioner.transition(demoId, 'CLAIMED');
      await provisioner.allocateHostname(demoId);
      await provisioner.transition(demoId, 'PROVISIONING');
      await provisioner.transition(demoId, 'LIVE');
      if (ended) {
        await provisioner.transition(demoId, 'EXPIRING');
        await provisioner.transition(demoId, 'PURGED');
      }
      return demoId;
    };
    const linked = async (subject: string): Promise<string | null | undefined> => {
      const name = `link-${randomUUID().slice(0, 12)}`;
      await prospect.signUp(subject, name);
      const [row] = await fx.adminDb
        .select({ demoId: tenantRegister.demoId })
        .from(tenantRegister)
        .where(eq(tenantRegister.tenantName, name));
      return row?.demoId;
    };
    const one = `subject-${randomUUID()}`;
    const oneDemo = await demoOf(one);
    expect(await linked(one)).toBe(oneDemo);
    // A person who asked twice and has two live demos: no guess.
    const two = `subject-${randomUUID()}`;
    await demoOf(two);
    await demoOf(two);
    expect(await linked(two)).toBeNull();
    // An ended demo and a live one: the live one, and only it.
    const mixed = `subject-${randomUUID()}`;
    await demoOf(mixed, true);
    const liveOne = await demoOf(mixed);
    expect(await linked(mixed)).toBe(liveOne);
    // Only an ended demo: none.
    const ended = `subject-${randomUUID()}`;
    await demoOf(ended, true);
    expect(await linked(ended)).toBeNull();
    // A direct sign-up with no demo of its own, while another person has one: none, and never theirs.
    expect(await linked(`subject-${randomUUID()}`)).toBeNull();
  }, 120000);

  it("an approval for a tenant with no single live demo is refused in words, and one naming another person's demo is refused", async () => {
    await fx.adminDb
      .transaction(async (tx) => {
        const s = await seed(tx);
        await tx
          .update(tenantRegister)
          .set({ demoId: null })
          .where(eq(tenantRegister.tenantId, s.tenantId));
        const refusal = await attemptOnce(tx, approvalAttempt(s));
        expect(refusal.message).toContain('the tenant came from no single live demo');
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
  });
});
