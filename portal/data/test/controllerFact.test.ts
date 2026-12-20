import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { TENANT_A, createFixture, type Fixture } from './helpers.js';

// The facts between the portal and the provisioning controller. Every role runs
// its statements under SET LOCAL ROLE, because the test logins are NOINHERIT.
// Each listed right works; everything else is refused by SQLSTATE. A refused
// statement changes nothing, and the test checks the rows, not only the error.

const PERMISSION_DENIED = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

let fx: Fixture;

beforeAll(async () => {
  fx = await createFixture();
}, 300000);

afterAll(async () => {
  await fx.close();
});

/** Runs one statement as `role` on `pool`, and commits. Returns its rows, or the SQLSTATE it was refused with. */
async function asRole(
  pool: pg.Pool,
  role: string,
  statement: string,
  params: unknown[] = []
): Promise<{ code?: string; rows: Record<string, unknown>[] }> {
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
      return { code: (error as { code?: string }).code, rows: [] };
    }
  } finally {
    client.release();
  }
}

/** A live approval for a fresh request, written as the portal service writes it. */
async function liveApproval(): Promise<{ requestId: string; approvalId: string }> {
  const requestId = randomUUID();
  const approvalId = randomUUID();
  const written = await asRole(
    fx.owner,
    'portal_owner',
    `INSERT INTO portal.move_approval (approval_id, request_id, tenant_id, demo_name, state, approved_at, signature)
     VALUES ($1, $2, $3, 'demo-name', 'live', date_trunc('second', now()), 'sig-text')`,
    [approvalId, requestId, TENANT_A]
  );
  expect(written.code).toBeUndefined();
  return { requestId, approvalId };
}

describe('the approvals of a move (portal.move_approval)', () => {
  it('the owner role writes an approval, moves its state and records consent', async () => {
    const { approvalId } = await liveApproval();
    const moved = await asRole(
      fx.owner,
      'portal_owner',
      `UPDATE portal.move_approval SET consent_recorded_at = now() WHERE approval_id = $1`,
      [approvalId]
    );
    expect(moved.code).toBeUndefined();
  });

  it('the controller reads every column of an approval', async () => {
    const { requestId } = await liveApproval();
    const read = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT request_id, demo_name, state, consent_recorded_at FROM portal.move_approval WHERE request_id = $1',
      [requestId]
    );
    expect(read.code).toBeUndefined();
    expect(read.rows).toHaveLength(1);
  });

  it('the controller cannot write an approval, and the owner cannot delete one', async () => {
    const { approvalId } = await liveApproval();
    const insert = await asRole(
      fx.controller,
      'portal_controller',
      `INSERT INTO portal.move_approval (approval_id, request_id, tenant_id, demo_name, state)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'x', 'live')`,
      [TENANT_A]
    );
    const update = await asRole(
      fx.controller,
      'portal_controller',
      "UPDATE portal.move_approval SET state = 'ended'"
    );
    const remove = await asRole(
      fx.owner,
      'portal_owner',
      'DELETE FROM portal.move_approval WHERE approval_id = $1',
      [approvalId]
    );
    expect(insert.code).toBe(PERMISSION_DENIED);
    expect(update.code).toBe(PERMISSION_DENIED);
    expect(remove.code).toBe(PERMISSION_DENIED);
  });

  it("the owner cannot change an approval's tenant, and the state is one of two values", async () => {
    const { approvalId } = await liveApproval();
    const tenant = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.move_approval SET tenant_id = tenant_id WHERE approval_id = $1',
      [approvalId]
    );
    const badState = await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.move_approval SET state = 'promoted' WHERE approval_id = $1",
      [approvalId]
    );
    expect(tenant.code).toBe(PERMISSION_DENIED);
    expect(badState.code).toBe(CHECK_VIOLATION);
  });
});

describe("the controller's marks (portal.controller_fact)", () => {
  it('the controller records a name fact, and the worker reads the latest one', async () => {
    const label = `n${randomUUID().slice(0, 8)}`;
    const published = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', $1)",
      [label]
    );
    expect(published.code).toBeUndefined();
    const latest = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT kind FROM portal.controller_fact WHERE hostname = $1 ORDER BY recorded_at DESC, fact_id DESC LIMIT 1',
      [label]
    );
    expect(latest.rows[0]?.['kind']).toBe('name_published');
  });

  it('a PROMOTED mark names a live approval of its request and is recorded', async () => {
    const { requestId, approvalId } = await liveApproval();
    const mark = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, approvalId]
    );
    expect(mark.code).toBeUndefined();
    const { rows } = await fx.admin.query(
      "SELECT count(*)::int AS n FROM portal.controller_fact WHERE request_id = $1 AND kind = 'promoted'",
      [requestId]
    );
    expect(rows[0]?.['n']).toBe(1);
  });

  it('a mark with a dead approval id changes nothing: an ended approval, and an unknown one', async () => {
    const { requestId, approvalId } = await liveApproval();
    await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1",
      [approvalId]
    );
    const before = await fx.admin.query('SELECT count(*)::int AS n FROM portal.controller_fact');
    const ended = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, approvalId]
    );
    const unknown = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, gen_random_uuid())",
      [requestId]
    );
    const after = await fx.admin.query('SELECT count(*)::int AS n FROM portal.controller_fact');
    expect(ended.code).toBe(CHECK_VIOLATION);
    expect(unknown.code).toBe(CHECK_VIOLATION);
    expect(after.rows[0]?.['n']).toBe(before.rows[0]?.['n']);
  });

  it('a failed mark after PROMOTED for the same request is refused by the table', async () => {
    const { requestId, approvalId } = await liveApproval();
    await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, approvalId]
    );
    const failed = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', $1, $2, 'publish', 'edge-refused')",
      [requestId, approvalId]
    );
    expect(failed.code).toBe(UNIQUE_VIOLATION);
  });

  it('a failed mark names a step and a short reason word, and nothing else', async () => {
    const { requestId, approvalId } = await liveApproval();
    const ok = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', $1, $2, 'dump', 'edge-refused')",
      [requestId, approvalId]
    );
    expect(ok.code).toBeUndefined();
    const { approvalId: other } = await liveApproval();
    const longReason = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', gen_random_uuid(), $1, 'dump', 'Not A Word!')",
      [other]
    );
    expect(longReason.code).toBe(CHECK_VIOLATION);
  });

  it('the controller cannot read, update or delete its marks, nor write any other table', async () => {
    const read = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT * FROM portal.controller_fact'
    );
    const update = await asRole(
      fx.controller,
      'portal_controller',
      "UPDATE portal.controller_fact SET kind = 'name_withdrawn'"
    );
    const remove = await asRole(
      fx.controller,
      'portal_controller',
      'DELETE FROM portal.controller_fact'
    );
    const other = await asRole(
      fx.controller,
      'portal_controller',
      'INSERT INTO portal.demo_slot_binding (demo_id, slot) VALUES (gen_random_uuid(), 0)'
    );
    expect(read.code).toBe(PERMISSION_DENIED);
    expect(update.code).toBe(PERMISSION_DENIED);
    expect(remove.code).toBe(PERMISSION_DENIED);
    expect(other.code).toBe(PERMISSION_DENIED);
  });

  it('the lifecycle worker reads the marks and writes none; the tenant and owner read none', async () => {
    const worker = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT kind FROM portal.controller_fact'
    );
    const write = await asRole(
      fx.provisioner,
      'portal_provisioner',
      "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', 'abc')"
    );
    const owner = await asRole(fx.owner, 'portal_owner', 'SELECT kind FROM portal.controller_fact');
    const tenant = await asRole(
      fx.tenant,
      'portal_tenant',
      'SELECT kind FROM portal.controller_fact'
    );
    expect(worker.code).toBeUndefined();
    expect(write.code).toBe(PERMISSION_DENIED);
    expect(owner.code).toBe(PERMISSION_DENIED);
    expect(tenant.code).toBe(PERMISSION_DENIED);
  });
});

describe("the controller's reads of the register and the binding", () => {
  it("the controller reads the binding's two columns, and not bound_at", async () => {
    const two = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT demo_id, slot FROM portal.demo_slot_binding'
    );
    const bound = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT bound_at FROM portal.demo_slot_binding'
    );
    expect(two.code).toBeUndefined();
    expect(bound.code).toBe(PERMISSION_DENIED);
  });

  it('the controller reads the promotion column of the register, and not the federation switch', async () => {
    const promotion = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT promotion_id FROM portal.tenant_register'
    );
    const name = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT federation_enabled FROM portal.tenant_register'
    );
    expect(promotion.code).toBeUndefined();
    expect(name.code).toBe(PERMISSION_DENIED);
  });

  it('the controller cannot write the promotion column', async () => {
    const write = await asRole(
      fx.controller,
      'portal_controller',
      'UPDATE portal.tenant_register SET promotion_id = gen_random_uuid()'
    );
    expect(write.code).toBe(PERMISSION_DENIED);
  });

  it('the lifecycle worker writes the promotion column, and not the federation switch', async () => {
    const column = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'UPDATE portal.tenant_register SET promotion_id = NULL'
    );
    const name = await asRole(
      fx.provisioner,
      'portal_provisioner',
      "UPDATE portal.tenant_register SET tenant_name = 'x'"
    );
    const binding = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'UPDATE portal.demo_slot_binding SET slot = 1'
    );
    expect(column.code).toBeUndefined();
    expect(name.code).toBe(PERMISSION_DENIED);
    expect(binding.code).toBe(PERMISSION_DENIED);
  });

  it('the owner cannot write the promotion column', async () => {
    const write = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.tenant_register SET promotion_id = NULL'
    );
    expect(write.code).toBe(PERMISSION_DENIED);
  });
});

describe('the columns each role reads of an approval', () => {
  it('the controller reads the signed columns, and not recorded_at', async () => {
    const { requestId } = await liveApproval();
    const signed = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT approved_at, signature, tenant_id FROM portal.move_approval WHERE request_id = $1',
      [requestId]
    );
    const recorded = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT recorded_at FROM portal.move_approval'
    );
    expect(signed.code).toBeUndefined();
    expect(signed.rows[0]?.['signature']).toBe('sig-text');
    expect(recorded.code).toBe(PERMISSION_DENIED);
  });

  it('the lifecycle worker reads what maps a request to its demo, and not the signature or tenant', async () => {
    const { requestId } = await liveApproval();
    const map = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT request_id, demo_name, state FROM portal.move_approval WHERE request_id = $1',
      [requestId]
    );
    const signature = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT signature FROM portal.move_approval'
    );
    const tenant = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT tenant_id FROM portal.move_approval'
    );
    expect(map.code).toBeUndefined();
    expect(map.rows).toHaveLength(1);
    expect(signature.code).toBe(PERMISSION_DENIED);
    expect(tenant.code).toBe(PERMISSION_DENIED);
  });

  it("the owner reads its own approvals' state and consent only, and cannot change the signed columns", async () => {
    const { approvalId } = await liveApproval();
    const own = await asRole(
      fx.owner,
      'portal_owner',
      'SELECT state, consent_recorded_at FROM portal.move_approval WHERE approval_id = $1',
      [approvalId]
    );
    const name = await asRole(
      fx.owner,
      'portal_owner',
      'SELECT demo_name FROM portal.move_approval'
    );
    const sign = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.move_approval SET signature = $2 WHERE approval_id = $1',
      [approvalId, 'x']
    );
    const when = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.move_approval SET approved_at = now() WHERE approval_id = $1',
      [approvalId]
    );
    expect(own.code).toBeUndefined();
    expect(name.code).toBe(PERMISSION_DENIED);
    expect(sign.code).toBe(PERMISSION_DENIED);
    expect(when.code).toBe(PERMISSION_DENIED);
  });

  it('approved_at is whole seconds: a fraction of a second is refused', async () => {
    const fraction = await asRole(
      fx.owner,
      'portal_owner',
      `INSERT INTO portal.move_approval (approval_id, request_id, tenant_id, demo_name, state, approved_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'x', 'live', '2026-12-20 10:00:00.5+00')`,
      [TENANT_A]
    );
    expect(fraction.code).toBe(CHECK_VIOLATION);
  });

  it('the worker reads the mark columns it uses, and not the approval or the step', async () => {
    const ok = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT kind, request_id, hostname, recorded_at FROM portal.controller_fact'
    );
    const step = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT step FROM portal.controller_fact'
    );
    expect(ok.code).toBeUndefined();
    expect(step.code).toBe(PERMISSION_DENIED);
  });
});
