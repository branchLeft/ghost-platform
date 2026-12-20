import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import { createFixture, type Fixture } from './helpers.js';

// One move, played start to finish against a real database that the repository's
// migrations built, with the real logins and nothing else: the customer asks, the
// owner approves, the controller reads what was approved, a first attempt fails, the
// owner approves again, the second attempt succeeds and writes PROMOTED once, and the
// lifecycle worker reads the marks, retires the demo's name and frees the slot.
//
// Each statement is the one its program runs (the portal's writer, the controller's
// reads and marks, the worker's reads); every login runs under SET LOCAL ROLE because
// the test logins are NOINHERIT. A refused statement changes nothing.

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

type Outcome = { code?: string; message?: string; rows: Record<string, unknown>[] };

/** One statement as `role`, committed. Returns its rows, or the SQLSTATE it was refused with. */
async function run(
  pool: pg.Pool,
  role: string,
  statement: string,
  params: unknown[] = []
): Promise<Outcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    try {
      const result = await client.query(statement, params);
      await client.query('COMMIT');
      return { rows: result.rows };
    } catch (error) {
      await client.query('ROLLBACK');
      const found = error as { code?: string; message?: string };
      return { code: found.code, message: found.message, rows: [] };
    }
  } finally {
    client.release();
  }
}

/** Several statements as `role` in one transaction; all or none. */
async function unit(
  pool: pg.Pool,
  role: string,
  statements: readonly { sql: string; params?: unknown[] }[]
): Promise<{ code?: string; rows: Record<string, unknown>[][] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const rows: Record<string, unknown>[][] = [];
    try {
      for (const statement of statements) {
        rows.push((await client.query(statement.sql, statement.params ?? [])).rows);
      }
      await client.query('COMMIT');
      return { rows };
    } catch (error) {
      await client.query('ROLLBACK');
      return { code: (error as { code?: string }).code, rows: [] };
    }
  } finally {
    client.release();
  }
}

const PERMISSION_DENIED = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

/** Whole seconds, as the portal signs them. */
const wholeSecond = (at: Date): string => `${at.toISOString().slice(0, 19)}Z`;
const HOUR = 3_600_000;

interface Consent {
  readonly id: string;
  readonly recordedAt: string;
  readonly wordingVersion: string;
}

interface Approval {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  readonly consent: Consent;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly signature: string;
}

function approvalOf(
  requestId: string,
  tenantId: string,
  demoId: string,
  consent: Consent,
  approvedAt: Date
): Approval {
  return {
    approvalId: randomUUID(),
    requestId,
    tenantId,
    demoId,
    consent,
    approvedAt: wholeSecond(approvedAt),
    expiresAt: wholeSecond(new Date(approvedAt.getTime() + 24 * HOUR)),
    signature: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----',
  };
}

/**
 * The portal's approval, as the owner login writes it in one transaction: the request's live
 * approval ends, the new one is written, and the tenant's register row names the promotion.
 */
function approve(a: Approval): Promise<{ code?: string; rows: Record<string, unknown>[][] }> {
  return unit(fx.owner, 'portal_owner', [
    {
      sql: "UPDATE portal.move_approval SET state = 'ended' WHERE request_id = $1 AND state = 'live' RETURNING approval_id",
      params: [a.requestId],
    },
    {
      sql: `INSERT INTO portal.move_approval
              (approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at,
               consent_wording_version, approved_at, expires_at, signature, state)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'live')`,
      params: [
        a.approvalId,
        a.requestId,
        a.tenantId,
        a.demoId,
        a.consent.id,
        a.consent.recordedAt,
        a.consent.wordingVersion,
        a.approvedAt,
        a.expiresAt,
        a.signature,
      ],
    },
    {
      sql: 'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
      params: [a.requestId, a.tenantId],
    },
  ]);
}

/**
 * A demo made the way the product makes one, and nothing handed in: the prospect's own login
 * records the request (which makes the demo's id), the same verified subject signs up under a
 * name (the database links the tenant to that demo), and the lifecycle worker's login brings the
 * demo to PROMOTING. The tenant and demo ids are then read back as the console's login reads them.
 */
async function signedUpDemo(
  slot: number,
  name: string
): Promise<{ demoId: string; tenantId: string; label: string }> {
  const prospect = new ProspectDb(fx.prospect);
  const subject = `subject-${randomUUID()}`;
  const { demoId } = await prospect.submit({
    verifiedSubject: subject,
    verifiedAddress: `move-${randomUUID().slice(0, 8)}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const label = await provisioner.allocateHostname(demoId);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.bindSlot(demoId, slot);
  await provisioner.transition(demoId, 'LIVE');
  await prospect.signUp(subject, name);
  await provisioner.transition(demoId, 'PROMOTING');
  const row = await run(
    fx.owner,
    'portal_owner',
    'SELECT tenant_id, demo_id FROM portal.tenant_register WHERE tenant_name = $1',
    [name]
  );
  expect(row.code).toBeUndefined();
  expect(row.rows).toHaveLength(1);
  expect(row.rows[0]?.['demo_id']).toBe(demoId);
  return { demoId, tenantId: row.rows[0]?.['tenant_id'] as string, label };
}

describe("the whole move of a demo to a customer's own site", () => {
  it('asks, approves, fails once, approves again, succeeds once, and the worker closes the demo', async () => {
    const { demoId, tenantId, label } = await signedUpDemo(2, 'moved-site');
    const requestId = randomUUID();
    const start = new Date('2026-12-21T10:00:00.700Z');

    // 1. The customer asks. The consent (id, time, version of the words) is the portal's own.
    const firstConsent: Consent = {
      id: randomUUID(),
      recordedAt: wholeSecond(new Date(start.getTime() - HOUR)),
      wordingVersion: 'move-words-3',
    };

    // 2. The owner approves, once, in the console's transaction. The demo's id is the one the
    // console login read from the tenant's register row (the sign-up put it there).
    const first = approvalOf(requestId, tenantId, demoId, firstConsent, start);
    expect((await approve(first)).code).toBeUndefined();

    // 3. The controller reads the approved facts, every column it needs, as they were signed.
    const live = await run(
      fx.controller,
      'portal_controller',
      `SELECT approval_id, request_id, demo_id, consent_id, consent_wording_version, signature, state,
              to_char(consent_recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS consent_at,
              to_char(approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS approved_at,
              to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at
         FROM portal.move_approval WHERE request_id = $1 AND state = 'live'`,
      [requestId]
    );
    expect(live.code).toBeUndefined();
    expect(live.rows).toEqual([
      {
        approval_id: first.approvalId,
        request_id: requestId,
        demo_id: demoId,
        consent_id: firstConsent.id,
        consent_wording_version: 'move-words-3',
        signature: first.signature,
        state: 'live',
        consent_at: firstConsent.recordedAt,
        approved_at: '2026-12-21T10:00:00Z',
        expires_at: '2026-12-22T10:00:00Z',
      },
    ]);
    const promotion = await run(
      fx.controller,
      'portal_controller',
      'SELECT promotion_id, tenant_name FROM portal.tenant_register WHERE tenant_id = $1',
      [tenantId]
    );
    expect(promotion.rows).toEqual([{ promotion_id: requestId, tenant_name: 'moved-site' }]);
    const demo = await run(
      fx.controller,
      'portal_controller',
      `SELECT b.slot, r.label FROM portal.demo_slot_binding b
         JOIN portal.hostname_register r ON r.demo_id = b.demo_id WHERE b.demo_id = $1`,
      [demoId]
    );
    expect(demo.rows).toEqual([{ slot: 2, label }]);
    const marks = (): Promise<Outcome> =>
      run(
        fx.controller,
        'portal_controller',
        'SELECT kind, approval_id FROM portal.controller_fact WHERE request_id = $1 ORDER BY kind',
        [requestId]
      );
    expect((await marks()).rows).toEqual([]);

    // 4. The first attempt fails, with the controller's own step and reason words.
    const failed = await run(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', $1, $2, 'import-promotion', 'import-not-passed')",
      [requestId, first.approvalId]
    );
    expect(failed.code).toBeUndefined();
    expect((await marks()).rows).toEqual([{ kind: 'failed', approval_id: first.approvalId }]);

    // 5. The owner's login reads why, and approves again: a new row under a new id.
    const why = await run(
      fx.owner,
      'portal_owner',
      'SELECT kind, step, reason FROM portal.controller_fact WHERE approval_id = $1',
      [first.approvalId]
    );
    expect(why.rows).toEqual([
      { kind: 'failed', step: 'import-promotion', reason: 'import-not-passed' },
    ]);
    const asked = new Date(start.getTime() + 2 * HOUR);
    const second = approvalOf(
      requestId,
      tenantId,
      demoId,
      {
        id: randomUUID(),
        recordedAt: wholeSecond(new Date(asked.getTime() - HOUR)),
        wordingVersion: 'move-words-4',
      },
      asked
    );
    const reapproved = await approve(second);
    expect(reapproved.code).toBeUndefined();
    expect(reapproved.rows[0]).toEqual([{ approval_id: first.approvalId }]);

    // 6. The controller sees the new approval live, and the old one ended with its failure.
    const states = await run(
      fx.controller,
      'portal_controller',
      'SELECT approval_id, state, consent_wording_version FROM portal.move_approval WHERE request_id = $1 ORDER BY approved_at',
      [requestId]
    );
    expect(states.rows).toEqual([
      { approval_id: first.approvalId, state: 'ended', consent_wording_version: 'move-words-3' },
      { approval_id: second.approvalId, state: 'live', consent_wording_version: 'move-words-4' },
    ]);

    // 7. The second attempt succeeds. The controller records the names, then PROMOTED, once.
    const names = await unit(fx.controller, 'portal_controller', [
      {
        sql: "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', 'moved-site')",
      },
      {
        sql: "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_withdrawn', $1)",
        params: [label],
      },
    ]);
    expect(names.code).toBeUndefined();
    const promoted = await run(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, second.approvalId]
    );
    expect(promoted.code).toBeUndefined();
    const again = await run(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, second.approvalId]
    );
    expect([UNIQUE_VIOLATION, CHECK_VIOLATION]).toContain(again.code);
    expect((await marks()).rows).toEqual([
      { kind: 'failed', approval_id: first.approvalId },
      { kind: 'promoted', approval_id: second.approvalId },
    ]);
    // The controller cannot read the time the facts were recorded in, nor choose it.
    expect(
      (
        await run(
          fx.controller,
          'portal_controller',
          'SELECT recorded_at FROM portal.controller_fact'
        )
      ).code
    ).toBe(PERMISSION_DENIED);

    // 8. The lifecycle worker reads the marks and the demo each names, then closes the demo.
    const toClose = await run(
      fx.provisioner,
      'portal_provisioner',
      `SELECT DISTINCT f.request_id, a.demo_id
         FROM portal.controller_fact f JOIN portal.move_approval a ON a.request_id = f.request_id
        WHERE f.kind = 'promoted'`
    );
    expect(toClose.rows).toEqual([{ request_id: requestId, demo_id: demoId }]);
    const nameStates = await run(
      fx.provisioner,
      'portal_provisioner',
      `SELECT DISTINCT ON (hostname) hostname, kind FROM portal.controller_fact
        WHERE hostname IS NOT NULL ORDER BY hostname, recorded_at DESC, fact_id DESC`
    );
    expect(nameStates.rows).toEqual(
      expect.arrayContaining([
        { hostname: 'moved-site', kind: 'name_published' },
        { hostname: label, kind: 'name_withdrawn' },
      ])
    );
    expect(await provisioner.boundSlot(demoId)).toBe(2);
    expect(await provisioner.hostname(demoId)).toBe(label);
    await provisioner.transition(demoId, 'PROMOTED');
    await provisioner.retireHostname(label);
    const holders = await run(
      fx.provisioner,
      'portal_provisioner',
      'SELECT demo_id FROM portal.demo_slot_binding WHERE slot = 2'
    );
    expect(holders.rows).toEqual([{ demo_id: demoId }]);
    const retired = await fx.admin.query(
      'SELECT label FROM portal.hostname_retirement WHERE label = $1',
      [label]
    );
    expect(retired.rows).toEqual([{ label }]);
    expect((await provisioner.currentState(demoId))?.toState).toBe('PROMOTED');

    // Nothing was lost or made twice: two approvals (one ended), one failed mark, one PROMOTED.
    const final = await fx.admin.query(
      `SELECT (SELECT count(*)::int FROM portal.move_approval WHERE request_id = $1) AS approvals,
              (SELECT count(*)::int FROM portal.move_approval WHERE request_id = $1 AND state = 'live') AS live,
              (SELECT count(*)::int FROM portal.controller_fact WHERE request_id = $1 AND kind = 'failed') AS failed,
              (SELECT count(*)::int FROM portal.controller_fact WHERE request_id = $1 AND kind = 'promoted') AS promoted`,
      [requestId]
    );
    expect(final.rows).toEqual([{ approvals: 2, live: 1, failed: 1, promoted: 1 }]);
  });

  it("a customer's login sees nothing of any customer, and the other tenant's register row stays unnamed", async () => {
    const { demoId, tenantId } = await signedUpDemo(3, 'other-site');
    const requestId = randomUUID();
    const a = approvalOf(
      requestId,
      tenantId,
      demoId,
      {
        id: randomUUID(),
        recordedAt: '2026-12-21T09:00:00Z',
        wordingVersion: 'move-words-3',
      },
      new Date('2026-12-21T10:00:00Z')
    );
    expect((await approve(a)).code).toBeUndefined();
    // The customer's role holds no privilege on either table, on any column.
    const held = await fx.admin.query(
      `SELECT c.relname AS t, p AS priv
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
              unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
        WHERE n.nspname = 'portal' AND c.relname IN ('move_approval', 'controller_fact')
          AND (has_table_privilege('portal_tenant', c.oid, p)
               OR (p IN ('SELECT','INSERT','UPDATE','REFERENCES') AND EXISTS (
                    SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                      AND has_column_privilege('portal_tenant', c.oid, a.attnum, p))))`
    );
    expect(held.rows).toEqual([]);
    const bystander = await signedUpDemo(5, 'bystander-site');
    const own = await fx.admin.query(
      'SELECT promotion_id FROM portal.tenant_register WHERE tenant_id = $1',
      [bystander.tenantId]
    );
    expect(own.rows).toEqual([{ promotion_id: null }]);
  });

  it('the move refuses a second PROMOTED, a failure after PROMOTED, and a mark under an approval of another request', async () => {
    const { demoId, tenantId } = await signedUpDemo(4, 'third-site');
    const requestId = randomUUID();
    const a = approvalOf(
      requestId,
      tenantId,
      demoId,
      {
        id: randomUUID(),
        recordedAt: '2026-12-21T09:00:00Z',
        wordingVersion: 'move-words-3',
      },
      new Date('2026-12-21T10:00:00Z')
    );
    expect((await approve(a)).code).toBeUndefined();
    const other = await run(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [randomUUID(), a.approvalId]
    );
    expect(other.code).toBe(CHECK_VIOLATION);
    expect(
      (
        await run(
          fx.controller,
          'portal_controller',
          "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
          [requestId, a.approvalId]
        )
      ).code
    ).toBeUndefined();
    const late = await run(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', $1, $2, 'record-promoted', 'step-failed')",
      [requestId, a.approvalId]
    );
    expect(late.code).toBeDefined();
    const count = await fx.admin.query(
      "SELECT count(*)::int AS n FROM portal.controller_fact WHERE request_id = $1 AND kind = 'failed'",
      [requestId]
    );
    expect(count.rows[0]?.['n']).toBe(0);
  });
});
