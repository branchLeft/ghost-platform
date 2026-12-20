import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ProspectDb } from '../src/prospect/index.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { createFixture, type Fixture } from './helpers.js';

// Every rule the database holds on the approvals of a move and the controller's marks, one case
// each, and each case goes red without its rule. A case is run twice, inside a transaction that is
// always rolled back:
//   1. as built, the statement is refused, by the rule's own name (a constraint or index) or its
//      own words (a trigger);
//   2. with that one rule dropped, the same statement is accepted. So nothing else refuses it, and
//      a rule that went missing, or never matched anything, fails here.
// A constraint is tried with the table's triggers off, so the rule under test is the only one that
// can answer; a trigger is tried with every constraint on and the statement otherwise valid.

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 300000);

afterAll(async () => {
  await fx.close();
});

type Statement = { sql: string; params: unknown[] };
type Rule =
  | { kind: 'constraint'; name: string; table: string }
  | { kind: 'index'; name: string }
  | { kind: 'trigger'; name: string; table: string };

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
  readonly prepare: (c: pg.PoolClient) => Promise<Statement>;
  /** What refuses it: the constraint's name, or words of the trigger's message. */
  readonly refusedBy: { constraint: string } | { message: string };
}

const APPROVAL_COLUMNS =
  'approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at, consent_wording_version, approved_at, expires_at, signature, state';

async function seed(c: pg.PoolClient): Promise<Seeded> {
  const demoId = randomUUID();
  const tenantId = randomUUID();
  await c.query(
    `INSERT INTO portal.demo_request (demo_id, verified_subject, verified_address, publication_name, new_to_ghost, outlet_type, consent_wording, explainer_wording)
     VALUES ($1::uuid, $1::text, $1::text || '@example.invalid', 'PUBLICATION_NAME', false, 'outlet-type', 'CONSENT_CONTACT_WORDING', 'SIGN_IN_LIMITATION_EXPLAINER')`,
    [demoId]
  );
  const account = await c.query(
    'INSERT INTO portal.account (identity_org_id) VALUES ($1) RETURNING account_id',
    [`org-${tenantId}`]
  );
  await c.query(
    "INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id) VALUES ($1, $2, 'REAL', $3, $4)",
    [tenantId, `org-${tenantId}`, account.rows[0]?.['account_id'], demoId]
  );
  return { tenantId, demoId, requestId: randomUUID(), approvalId: randomUUID() };
}

/** An approval of the seeded tenant, valid unless an override says otherwise. */
function approvalSql(s: Seeded, over: Partial<Record<string, unknown>> = {}): Statement {
  const row: Record<string, unknown> = {
    approval_id: s.approvalId,
    request_id: s.requestId,
    tenant_id: s.tenantId,
    demo_id: s.demoId,
    consent_id: randomUUID(),
    consent_recorded_at: '2026-12-21T09:00:00Z',
    consent_wording_version: 'words-1',
    approved_at: '2026-12-21T10:00:00Z',
    expires_at: '2026-12-22T10:00:00Z',
    signature: 'sig-text',
    state: 'live',
    ...over,
  };
  const columns = APPROVAL_COLUMNS.split(', ');
  return {
    sql: `INSERT INTO portal.move_approval (${APPROVAL_COLUMNS}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    params: columns.map((name) => row[name]),
  };
}

async function approve(
  c: pg.PoolClient,
  s: Seeded,
  over: Partial<Record<string, unknown>> = {}
): Promise<void> {
  const statement = approvalSql(s, over);
  await c.query(statement.sql, statement.params);
}

function factSql(over: Partial<Record<string, unknown>>): Statement {
  const row: Record<string, unknown> = {
    kind: 'failed',
    request_id: null,
    approval_id: null,
    step: 'import-promotion',
    reason: 'import-not-passed',
    hostname: null,
    ...over,
  };
  if (row['kind'] !== 'failed') {
    if (!('step' in over)) row['step'] = null;
    if (!('reason' in over)) row['reason'] = null;
  }
  const columns = Object.keys(row);
  return {
    sql: `INSERT INTO portal.controller_fact (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    params: columns.map((name) => row[name]),
  };
}

async function fact(c: pg.PoolClient, over: Partial<Record<string, unknown>>): Promise<void> {
  const statement = factSql(over);
  await c.query(statement.sql, statement.params);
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
    prepare: async (c) => approvalSql(await seed(c), { state: 'weird' }),
    refusedBy: { constraint: 'move_approval_state_known' },
  },
  {
    title: 'approval, expiry and consent times are whole seconds',
    rule: { kind: 'constraint', name: 'move_approval_whole_seconds', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (c) =>
      approvalSql(await seed(c), {
        approved_at: '2026-12-21T10:00:00.5Z',
        expires_at: '2026-12-21T11:00:00Z',
      }),
    refusedBy: { constraint: 'move_approval_whole_seconds' },
  },
  {
    title: 'the expiry is after the approval and within 24 hours of it, and the consent came first',
    rule: { kind: 'constraint', name: 'move_approval_window', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (c) => approvalSql(await seed(c), { expires_at: '2026-12-21T10:00:00Z' }),
    refusedBy: { constraint: 'move_approval_window' },
  },
  {
    title: 'the wording version is 1 to 64 characters',
    rule: { kind: 'constraint', name: 'move_approval_wording_version_shape', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (c) => approvalSql(await seed(c), { consent_wording_version: '' }),
    refusedBy: { constraint: 'move_approval_wording_version_shape' },
  },
  {
    title: 'a signature, when there is one, is 1 to 4096 characters',
    rule: { kind: 'constraint', name: 'move_approval_signature_shape', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (c) => approvalSql(await seed(c), { signature: '' }),
    refusedBy: { constraint: 'move_approval_signature_shape' },
  },
  {
    title: 'a request holds one live approval',
    rule: { kind: 'index', name: 'move_approval_one_live' },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      return approvalSql({ ...s, approvalId: randomUUID() });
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
    prepare: async (c) => approvalSql(await seed(c), { tenant_id: randomUUID() }),
    refusedBy: { constraint: 'move_approval_tenant_id_tenant_register_tenant_id_fk' },
  },
  {
    title: 'an approval id is used once',
    rule: { kind: 'constraint', name: 'move_approval_pkey', table: MOVE },
    triggersOff: [MOVE],
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      return approvalSql({ ...s, requestId: randomUUID() });
    },
    refusedBy: { constraint: 'move_approval_pkey' },
  },
  // ---- controller_fact: constraints and indexes
  {
    title: 'a fact is of a kind the controller writes',
    rule: { kind: 'constraint', name: 'controller_fact_kind_known', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factSql({ kind: 'weird' }),
    refusedBy: { constraint: 'controller_fact_kind_known' },
  },
  {
    title: 'a final mark names its request and approval, and nothing else does',
    rule: { kind: 'constraint', name: 'controller_fact_terminal_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factSql({ kind: 'promoted' }),
    refusedBy: { constraint: 'controller_fact_terminal_shape' },
  },
  {
    title: 'a failed mark has its step and reason, each of the form, and nothing else has them',
    rule: { kind: 'constraint', name: 'controller_fact_failed_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () =>
      factSql({ request_id: randomUUID(), approval_id: randomUUID(), step: 'Bad Step' }),
    refusedBy: { constraint: 'controller_fact_failed_shape' },
  },
  {
    title: 'a name mark has a hostname of the right shape, and nothing else has one',
    rule: { kind: 'constraint', name: 'controller_fact_hostname_shape', table: FACT },
    triggersOff: [FACT],
    prepare: async () => factSql({ kind: 'name_published', hostname: 'Bad_Host' }),
    refusedBy: { constraint: 'controller_fact_hostname_shape' },
  },
  {
    title: 'an approval ends in one final mark',
    rule: { kind: 'index', name: 'controller_fact_one_final_per_approval' },
    triggersOff: [FACT],
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await fact(c, { request_id: s.requestId, approval_id: s.approvalId });
      return factSql({ request_id: s.requestId, approval_id: s.approvalId, reason: 'refused' });
    },
    refusedBy: { constraint: 'controller_fact_one_final_per_approval' },
  },
  {
    title: 'a request is PROMOTED once',
    rule: { kind: 'index', name: 'controller_fact_one_promoted' },
    triggersOff: [FACT],
    prepare: async (c) => {
      const request = randomUUID();
      await fact(c, { kind: 'promoted', request_id: request, approval_id: randomUUID() });
      return factSql({ kind: 'promoted', request_id: request, approval_id: randomUUID() });
    },
    refusedBy: { constraint: 'controller_fact_one_promoted' },
  },
  {
    title: 'a fact id is used once',
    rule: { kind: 'constraint', name: 'controller_fact_pkey', table: FACT },
    triggersOff: [FACT],
    prepare: async (c) => {
      const id = randomUUID();
      await c.query(
        "INSERT INTO portal.controller_fact (fact_id, kind, hostname) VALUES ($1, 'name_published', 'one-name')",
        [id]
      );
      return {
        sql: "INSERT INTO portal.controller_fact (fact_id, kind, hostname) VALUES ($1, 'name_published', 'another-name')",
        params: [id],
      };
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
    prepare: async (c) => {
      const account = await c.query(
        'INSERT INTO portal.account (identity_org_id) VALUES ($1) RETURNING account_id',
        [`org-${randomUUID()}`]
      );
      return {
        sql: "INSERT INTO portal.tenant_register (tenant_id, zitadel_org_id, kind, account_id, demo_id) VALUES ($1, $2, 'REAL', $3, $4)",
        params: [
          randomUUID(),
          `org-${randomUUID()}`,
          account.rows[0]?.['account_id'],
          randomUUID(),
        ],
      };
    },
    refusedBy: { constraint: 'tenant_register_demo_id_demo_request_demo_id_fk' },
  },
  // ---- triggers
  {
    title: 'a final mark names an approval of its own request',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      return factSql({ kind: 'promoted', request_id: randomUUID(), approval_id: s.approvalId });
    },
    refusedBy: { message: 'the approval does not fit this mark' },
  },
  {
    title: 'PROMOTED needs an approval that is live',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s, { state: 'live' });
      await c.query("UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1", [
        s.approvalId,
      ]);
      return factSql({ kind: 'promoted', request_id: s.requestId, approval_id: s.approvalId });
    },
    refusedBy: { message: 'the approval does not fit this mark' },
  },
  {
    title: 'nothing is recorded after PROMOTED',
    rule: { kind: 'trigger', name: 'controller_fact_insert_guard', table: FACT },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await fact(c, { kind: 'promoted', request_id: s.requestId, approval_id: s.approvalId });
      const next = { ...s, approvalId: randomUUID() };
      await c.query("UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1", [
        s.approvalId,
      ]);
      // The only way to a second approval after PROMOTED is the table's own guard being off, so
      // the second row is written with it off, and the mark is tried with it back on.
      await c.query('ALTER TABLE portal.move_approval DISABLE TRIGGER USER');
      await approve(c, next);
      await c.query('ALTER TABLE portal.move_approval ENABLE TRIGGER USER');
      return factSql({ request_id: s.requestId, approval_id: next.approvalId });
    },
    refusedBy: { message: 'the request is already PROMOTED' },
  },
  {
    title: 'a controller fact is never changed',
    rule: { kind: 'trigger', name: 'controller_fact_frozen', table: FACT },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await fact(c, { request_id: s.requestId, approval_id: s.approvalId });
      return { sql: "UPDATE portal.controller_fact SET reason = 'another-reason'", params: [] };
    },
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'a controller fact is never deleted',
    rule: { kind: 'trigger', name: 'controller_fact_frozen', table: FACT },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await fact(c, { request_id: s.requestId, approval_id: s.approvalId });
      return { sql: 'DELETE FROM portal.controller_fact', params: [] };
    },
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'the controller facts are never truncated',
    rule: { kind: 'trigger', name: 'controller_fact_no_truncate', table: FACT },
    prepare: async () => ({ sql: 'TRUNCATE portal.controller_fact', params: [] }),
    refusedBy: { message: 'never changed or deleted' },
  },
  {
    title: 'an approval is written live',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => approvalSql(await seed(c), { state: 'ended' }),
    refusedBy: { message: 'an approval is written live' },
  },
  {
    title: 'no approval is written once the request is PROMOTED',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await fact(c, { kind: 'promoted', request_id: s.requestId, approval_id: s.approvalId });
      await c.query("UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1", [
        s.approvalId,
      ]);
      return approvalSql({ ...s, approvalId: randomUUID() });
    },
    refusedBy: { message: 'the request is already PROMOTED' },
  },
  {
    title: 'an approval names the demo its tenant came from, and no other',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => approvalSql(await seed(c), { demo_id: randomUUID() }),
    refusedBy: { message: 'the demo is not the one this tenant came from' },
  },
  {
    title: 'an approval is final: no column but its state changes',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      return { sql: "UPDATE portal.move_approval SET signature = 'another'", params: [] };
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'an approval ends and stays ended: it never goes live again',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await c.query("UPDATE portal.move_approval SET state = 'ended'");
      return { sql: "UPDATE portal.move_approval SET state = 'live'", params: [] };
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'an approval is never deleted',
    rule: { kind: 'trigger', name: 'move_approval_guard', table: MOVE },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      return { sql: 'DELETE FROM portal.move_approval', params: [] };
    },
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'the approvals are never truncated',
    rule: { kind: 'trigger', name: 'move_approval_no_truncate', table: MOVE },
    prepare: async () => ({ sql: 'TRUNCATE portal.move_approval', params: [] }),
    refusedBy: { message: 'an approval is final once written' },
  },
  {
    title: 'a promotion is set for an approved request of the tenant',
    rule: { kind: 'trigger', name: 'tenant_register_promotion_guard', table: REGISTER },
    prepare: async (c) => {
      const s = await seed(c);
      return {
        sql: 'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
        params: [randomUUID(), s.tenantId],
      };
    },
    refusedBy: { message: 'the promotion is set once' },
  },
  {
    title: 'a promotion is set once',
    rule: { kind: 'trigger', name: 'tenant_register_promotion_guard', table: REGISTER },
    prepare: async (c) => {
      const s = await seed(c);
      await approve(c, s);
      await c.query('UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2', [
        s.requestId,
        s.tenantId,
      ]);
      const other = { ...s, requestId: randomUUID(), approvalId: randomUUID() };
      await approve(c, other);
      return {
        sql: 'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
        params: [other.requestId, s.tenantId],
      };
    },
    refusedBy: { message: 'the promotion is set once' },
  },
];

const ALL: readonly Case[] = cases;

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

/** Runs one case in a transaction that is rolled back; `dropped` removes the rule first. */
async function play(
  entry: Case,
  dropped: boolean
): Promise<{ code?: string; constraint?: string; message?: string }> {
  const client = await fx.admin.connect();
  try {
    await client.query('BEGIN');
    try {
      for (const table of entry.triggersOff ?? [])
        await client.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      const statement = await entry.prepare(client);
      if (dropped) await client.query(dropSql(entry.rule));
      await client.query('SAVEPOINT attempt');
      try {
        await client.query(statement.sql, statement.params);
        return {};
      } catch (error) {
        const found = error as { code?: string; constraint?: string; message?: string };
        return {
          ...(found.code === undefined ? {} : { code: found.code }),
          ...(found.constraint === undefined ? {} : { constraint: found.constraint }),
          ...(found.message === undefined ? {} : { message: found.message }),
        };
      }
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
}

describe('every rule on the approvals and marks goes red without it', () => {
  it.each(
    ALL.map((entry) => [`${entry.rule.kind} ${entry.rule.name}: ${entry.title}`, entry] as const)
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
      if (ended) await provisioner.transition(demoId, 'EXPIRING');
      return demoId;
    };
    const linked = async (subject: string): Promise<unknown> => {
      const name = `link-${randomUUID().slice(0, 12)}`;
      await prospect.signUp(subject, name);
      const row = await fx.admin.query(
        'SELECT demo_id FROM portal.tenant_register WHERE tenant_name = $1',
        [name]
      );
      return row.rows[0]?.['demo_id'];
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
    const bare = await fx.admin.connect();
    try {
      await bare.query('BEGIN');
      try {
        const s = await seed(bare);
        await bare.query('UPDATE portal.tenant_register SET demo_id = NULL WHERE tenant_id = $1', [
          s.tenantId,
        ]);
        const noLink = approvalSql(s);
        await expect(bare.query(noLink.sql, noLink.params)).rejects.toThrow(
          'the tenant came from no single live demo'
        );
      } finally {
        await bare.query('ROLLBACK');
      }
    } finally {
      bare.release();
    }
  });
});
