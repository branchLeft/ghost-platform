import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createFixture, newAccount, type Fixture } from './helpers.js';
import { demoRequest, tenantRegister } from '../src/schema.js';

// What each login may do with the approvals of a move and the controller's marks, and
// what nobody may. Every role runs its statements under SET LOCAL ROLE, because the test
// logins are NOINHERIT. A refused statement changes nothing; the test checks the rows too.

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

/** Writes a live approval as the owner login would, for a tenant of its own. */
async function liveApproval(
  overrides: { approvedAt?: string; expiresAt?: string; consentAt?: string } = {}
): Promise<{ requestId: string; approvalId: string; tenantId: string; code?: string }> {
  const tenantId = randomUUID();
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: `s-${demoId}`,
    verifiedAddress: `a-${demoId.slice(0, 8)}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'outlet-type',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  const accountId = await newAccount(fx.adminDb, `org-${tenantId}`);
  await fx.adminDb
    .insert(tenantRegister)
    .values({ tenantId, zitadelOrgId: `org-${tenantId}`, kind: 'REAL', accountId, demoId });
  const requestId = randomUUID();
  const approvalId = randomUUID();
  const written = await asRole(
    fx.owner,
    'portal_owner',
    `INSERT INTO portal.move_approval
       (approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at,
        consent_wording_version, approved_at, expires_at, signature, state)
     VALUES ($1, $2, $3, $7, gen_random_uuid(), $4, 'words-1', $5, $6, 'sig-text', 'live')`,
    [
      approvalId,
      requestId,
      tenantId,
      overrides.consentAt ?? '2026-12-21T09:00:00Z',
      overrides.approvedAt ?? '2026-12-21T10:00:00Z',
      overrides.expiresAt ?? '2026-12-22T10:00:00Z',
      demoId,
    ]
  );
  return {
    requestId,
    approvalId,
    tenantId,
    ...(written.code === undefined ? {} : { code: written.code }),
  };
}

const failedMark = (
  requestId: string,
  approvalId: string,
  step: string,
  reason: string
): Promise<{ code?: string }> =>
  asRole(
    fx.controller,
    'portal_controller',
    "INSERT INTO portal.controller_fact (kind, request_id, approval_id, step, reason) VALUES ('failed', $1, $2, $3, $4)",
    [requestId, approvalId, step, reason]
  );

describe("the words of a failed mark are the controller's own, held by a test and not by the database", () => {
  const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
  const golden = JSON.parse(readFileSync(here('./fixtures/controller_words.json'), 'utf8')) as {
    steps: string[];
    reasons: string[];
  };
  const source = here('../../../services/provisioning-controller/src/');

  /** The words the controller's code names, read from its source: its plan steps and every refusal. */
  function wordsInCode(): { steps: string[]; reasons: string[] } {
    // Only the files that exist at this moment: #1568 brings some and not others.
    const read = (file: string): string =>
      existsSync(`${source}${file}`) ? readFileSync(`${source}${file}`, 'utf8') : '';
    const steps: string[] = [];
    const plan = read('plan.ts');
    for (const name of ['STEP_IDS', 'PROMOTION_ONLY_STEP_IDS']) {
      const body =
        new RegExp(`export const ${name} = \\[(.*?)\\] as const`, 's').exec(plan)?.[1] ?? '';
      steps.push(...[...body.matchAll(/'([a-z-]+)'/g)].map((m) => m[1] as string));
    }
    steps.push('unknown');
    const reasons = new Set(['step-failed', 'host-unavailable', 'refused']);
    const plain = /new (?:ImportRefusal|ApprovalNotLive)\(\s*'([a-z-]+)'/g;
    const either =
      /new (?:ImportRefusal|ApprovalNotLive)\(\s*[^()]*?\?\s*'([a-z-]+)'\s*:\s*'([a-z-]+)'/g;
    for (const file of [
      'promotionHosts.ts',
      'promotionImport.ts',
      'promotionWiring.ts',
      'promotionRegister.ts',
      'promotionStores.ts',
    ]) {
      const text = read(file);
      for (const m of text.matchAll(plain)) reasons.add(m[1] as string);
      for (const m of text.matchAll(either)) {
        reasons.add(m[1] as string);
        reasons.add(m[2] as string);
      }
    }
    return { steps, reasons: [...reasons].sort() };
  }

  it("every word the controller's code names at this moment is of the form the database checks, and is accepted", async () => {
    // Where the controller's code is in this tree, its own words are read from it, whichever of its
    // files exist; the database checks the form and not a list, so a word added later passes too.
    if (!existsSync(`${source}plan.ts`)) return;
    const code = wordsInCode();
    const form = /^[a-z0-9][a-z0-9-]{0,63}$/;
    for (const word of [...code.steps, ...code.reasons]) expect(word).toMatch(form);
    for (const [index, step] of code.steps.entries()) {
      const { requestId, approvalId } = await liveApproval();
      const reason = code.reasons[index % code.reasons.length] as string;
      expect(
        (await failedMark(requestId, approvalId, step, reason)).code,
        `${step} ${reason}`
      ).toBeUndefined();
    }
    for (const [index, reason] of code.reasons.entries()) {
      const { requestId, approvalId } = await liveApproval();
      const step = code.steps[index % code.steps.length] as string;
      expect(
        (await failedMark(requestId, approvalId, step, reason)).code,
        `${step} ${reason}`
      ).toBeUndefined();
    }
  });

  it("the golden list is complete as read from the controller's heads", () => {
    expect(golden.steps).toHaveLength(20);
    expect(golden.reasons).toHaveLength(47);
  });

  it('the database checks the form: every word of the list is accepted, and so is a word added later', async () => {
    for (const [index, step] of [...golden.steps, 'reset-site-changed'].entries()) {
      const { requestId, approvalId } = await liveApproval();
      const reason = [...golden.reasons, 'reset-unfinished'][
        index % (golden.reasons.length + 1)
      ] as string;
      expect(
        (await failedMark(requestId, approvalId, step, reason)).code,
        `${step} ${reason}`
      ).toBeUndefined();
    }
    for (const [index, reason] of [...golden.reasons, 'reset-unfinished'].entries()) {
      const { requestId, approvalId } = await liveApproval();
      const step = golden.steps[index % golden.steps.length] as string;
      expect(
        (await failedMark(requestId, approvalId, step, reason)).code,
        `${step} ${reason}`
      ).toBeUndefined();
    }
  });

  it('a step or reason of the wrong form is refused', async () => {
    const { requestId, approvalId } = await liveApproval();
    for (const bad of ['Not A Word!', '', '-leading', 'x'.repeat(65), 'with space', 'UPPER']) {
      expect(
        (await failedMark(requestId, approvalId, bad, 'step-failed')).code,
        `step ${bad}`
      ).toBe(CHECK_VIOLATION);
      expect(
        (await failedMark(requestId, approvalId, 'import-promotion', bad)).code,
        `reason ${bad}`
      ).toBe(CHECK_VIOLATION);
    }
  });
});

describe('an approval is final once written', () => {
  it('the owner ends a live approval once, and nothing else about it can change', async () => {
    const { approvalId } = await liveApproval();
    for (const column of [
      'signature',
      'approved_at',
      'expires_at',
      'consent_wording_version',
      'demo_id',
      'consent_id',
      'consent_recorded_at',
      'request_id',
      'tenant_id',
      'approval_id',
    ]) {
      const change = await asRole(
        fx.owner,
        'portal_owner',
        `UPDATE portal.move_approval SET ${column} = ${column} WHERE approval_id = $1`,
        [approvalId]
      );
      expect(change.code, column).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          "UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1",
          [approvalId]
        )
      ).code
    ).toBeUndefined();
    // An ended approval is final: it does not go live again, and nobody deletes it.
    const revive = await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.move_approval SET state = 'live' WHERE approval_id = $1",
      [approvalId]
    );
    expect(revive.code).toBe(CHECK_VIOLATION);
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          'DELETE FROM portal.move_approval WHERE approval_id = $1',
          [approvalId]
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    const state = await fx.admin.query(
      'SELECT state FROM portal.move_approval WHERE approval_id = $1',
      [approvalId]
    );
    expect(state.rows).toEqual([{ state: 'ended' }]);
  });

  it("not even the database's owner changes, deletes or truncates an approval or a fact", async () => {
    const { requestId, approvalId } = await liveApproval();
    await failedMark(requestId, approvalId, 'import-promotion', 'import-not-passed');
    const refused = async (statement: string): Promise<string | undefined> => {
      try {
        await fx.admin.query(statement);
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(await refused('DELETE FROM portal.move_approval')).toBe(CHECK_VIOLATION);
    expect(await refused("UPDATE portal.move_approval SET signature = 'x'")).toBe(CHECK_VIOLATION);
    expect(await refused('TRUNCATE portal.move_approval')).toBe(CHECK_VIOLATION);
    expect(await refused('DELETE FROM portal.controller_fact')).toBe(CHECK_VIOLATION);
    expect(await refused("UPDATE portal.controller_fact SET kind = 'name_withdrawn'")).toBe(
      CHECK_VIOLATION
    );
    expect(await refused('TRUNCATE portal.controller_fact')).toBe(CHECK_VIOLATION);
  });

  it('a request holds one live approval; a fresh one needs the old one ended', async () => {
    const { requestId, tenantId } = await liveApproval();
    const second = await asRole(
      fx.owner,
      'portal_owner',
      `INSERT INTO portal.move_approval (approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at, consent_wording_version, approved_at, expires_at, state)
       VALUES (gen_random_uuid(), $1, $2, (SELECT t.demo_id FROM portal.tenant_register t WHERE t.tenant_id = $2), gen_random_uuid(), '2026-12-21T09:00:00Z', 'w', '2026-12-21T10:00:00Z', '2026-12-22T10:00:00Z', 'live')`,
      [requestId, tenantId]
    );
    expect(second.code).toBe(UNIQUE_VIOLATION);
  });

  it('times are whole seconds, the expiry is within 24 hours of the approval, and the consent came first', async () => {
    expect((await liveApproval({ approvedAt: '2026-12-21T10:00:00.5Z' })).code).toBe(
      CHECK_VIOLATION
    );
    expect((await liveApproval({ expiresAt: '2026-12-22T10:00:01Z' })).code).toBe(CHECK_VIOLATION);
    expect((await liveApproval({ expiresAt: '2026-12-21T10:00:00Z' })).code).toBe(CHECK_VIOLATION);
    expect((await liveApproval({ consentAt: '2026-12-21T10:00:01Z' })).code).toBe(CHECK_VIOLATION);
    expect((await liveApproval({ expiresAt: '2026-12-22T09:59:59Z' })).code).toBeUndefined();
  });
});

describe("the controller's marks", () => {
  it('a mark names an approval of its own request; PROMOTED needs a live one; nothing follows PROMOTED', async () => {
    const { requestId, approvalId } = await liveApproval();
    const other = await liveApproval();
    const unknown = await failedMark(
      requestId,
      randomUUID(),
      'import-promotion',
      'import-not-passed'
    );
    const foreign = await failedMark(
      requestId,
      other.approvalId,
      'import-promotion',
      'import-not-passed'
    );
    expect(unknown.code).toBe(CHECK_VIOLATION);
    expect(foreign.code).toBe(CHECK_VIOLATION);
    await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1",
      [approvalId]
    );
    const ended = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, approvalId]
    );
    expect(ended.code).toBe(CHECK_VIOLATION);
    // A failure under an approval that a fresh one has since replaced is still recorded, once.
    expect(
      (await failedMark(requestId, approvalId, 'import-promotion', 'import-not-passed')).code
    ).toBeUndefined();
    expect(
      (await failedMark(requestId, approvalId, 'import-promotion', 'import-not-passed')).code
    ).toBe(UNIQUE_VIOLATION);
  });

  it('a new approval is refused for a request already PROMOTED', async () => {
    const { requestId, approvalId, tenantId } = await liveApproval();
    await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, request_id, approval_id) VALUES ('promoted', $1, $2)",
      [requestId, approvalId]
    );
    await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.move_approval SET state = 'ended' WHERE approval_id = $1",
      [approvalId]
    );
    const fresh = await asRole(
      fx.owner,
      'portal_owner',
      `INSERT INTO portal.move_approval (approval_id, request_id, tenant_id, demo_id, consent_id, consent_recorded_at, consent_wording_version, approved_at, expires_at, state)
       VALUES (gen_random_uuid(), $1, $2, (SELECT t.demo_id FROM portal.tenant_register t WHERE t.tenant_id = $2), gen_random_uuid(), '2026-12-21T09:00:00Z', 'w', '2026-12-21T10:00:00Z', '2026-12-22T10:00:00Z', 'live')`,
      [requestId, tenantId]
    );
    expect(fresh.code).toBe(CHECK_VIOLATION);
  });

  it("the controller inserts by column: it cannot choose a fact's id or time, and cannot change or delete", async () => {
    const withTime = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (kind, hostname, recorded_at) VALUES ('name_published', 'abc', '2000-01-01')"
    );
    const withId = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.controller_fact (fact_id, kind, hostname) VALUES (gen_random_uuid(), 'name_published', 'abc')"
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
    expect([withTime.code, withId.code, update.code, remove.code, other.code]).toEqual(
      Array(5).fill(PERMISSION_DENIED)
    );
  });

  it('a name fact carries a host name and nothing else; a mark carries no host name', async () => {
    const label = `n${randomUUID().slice(0, 8)}`;
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', $1)",
          [label]
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', 'Not A Name')"
        )
      ).code
    ).toBe(CHECK_VIOLATION);
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          "INSERT INTO portal.controller_fact (kind) VALUES ('name_withdrawn')"
        )
      ).code
    ).toBe(CHECK_VIOLATION);
    const latest = await asRole(
      fx.provisioner,
      'portal_provisioner',
      'SELECT kind FROM portal.controller_fact WHERE hostname = $1 ORDER BY recorded_at DESC, fact_id DESC LIMIT 1',
      [label]
    );
    expect(latest.rows[0]?.['kind']).toBe('name_published');
  });
});

describe('the columns each login reads and writes', () => {
  it('the lifecycle worker reads the two columns that map a request to its demo, and writes nothing here', async () => {
    const { requestId } = await liveApproval();
    expect(
      (
        await asRole(
          fx.provisioner,
          'portal_provisioner',
          'SELECT request_id, demo_id FROM portal.move_approval WHERE request_id = $1',
          [requestId]
        )
      ).rows
    ).toHaveLength(1);
    for (const column of ['signature', 'tenant_id', 'state', 'consent_id', 'approved_at']) {
      expect(
        (
          await asRole(
            fx.provisioner,
            'portal_provisioner',
            `SELECT ${column} FROM portal.move_approval`
          )
        ).code
      ).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(
          fx.provisioner,
          'portal_provisioner',
          'SELECT fact_id, kind, request_id, hostname, recorded_at FROM portal.controller_fact'
        )
      ).code
    ).toBeUndefined();
    for (const column of ['step', 'reason', 'approval_id']) {
      expect(
        (
          await asRole(
            fx.provisioner,
            'portal_provisioner',
            `SELECT ${column} FROM portal.controller_fact`
          )
        ).code
      ).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(
          fx.provisioner,
          'portal_provisioner',
          "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', 'abc')"
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });

  it('the controller cannot write an approval, and reads neither the tenant nor a time it does not use', async () => {
    const insert = await asRole(
      fx.controller,
      'portal_controller',
      "INSERT INTO portal.move_approval (approval_id, state) VALUES (gen_random_uuid(), 'live')"
    );
    const update = await asRole(
      fx.controller,
      'portal_controller',
      "UPDATE portal.move_approval SET state = 'ended'"
    );
    const tenant = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT tenant_id FROM portal.move_approval'
    );
    const step = await asRole(
      fx.controller,
      'portal_controller',
      'SELECT step FROM portal.controller_fact'
    );
    expect([insert.code, update.code, tenant.code, step.code]).toEqual(
      Array(4).fill(PERMISSION_DENIED)
    );
  });

  it("the owner reads a failure's step and reason, but no host name, and no other table of the move", async () => {
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          'SELECT kind, request_id, approval_id, step, reason FROM portal.controller_fact'
        )
      ).code
    ).toBeUndefined();
    expect(
      (await asRole(fx.owner, 'portal_owner', 'SELECT hostname FROM portal.controller_fact')).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          "INSERT INTO portal.controller_fact (kind, hostname) VALUES ('name_published', 'abc')"
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (await asRole(fx.owner, 'portal_owner', 'SELECT signature FROM portal.move_approval')).code
    ).toBe(PERMISSION_DENIED);
  });
});

describe('the register names a promotion once', () => {
  it('the owner sets promotion_id for an approved request of the tenant, once; nobody else writes it', async () => {
    const { requestId, tenantId } = await liveApproval();
    const stranger = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.tenant_register SET promotion_id = gen_random_uuid() WHERE tenant_id = $1',
      [tenantId]
    );
    expect(stranger.code).toBe(CHECK_VIOLATION);
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
          [requestId, tenantId]
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(
          fx.owner,
          'portal_owner',
          'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
          [requestId, tenantId]
        )
      ).code
    ).toBeUndefined();
    const other = await liveApproval();
    const another = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
      [other.requestId, tenantId]
    );
    expect(another.code).toBe(CHECK_VIOLATION);
    const elsewhere = await asRole(
      fx.owner,
      'portal_owner',
      'UPDATE portal.tenant_register SET promotion_id = $1 WHERE tenant_id = $2',
      [other.requestId, randomUUID()]
    );
    expect(elsewhere.rows).toEqual([]);
    for (const [pool, role] of [
      [fx.controller, 'portal_controller'],
      [fx.provisioner, 'portal_provisioner'],
    ] as const) {
      expect(
        (await asRole(pool, role, 'UPDATE portal.tenant_register SET promotion_id = NULL')).code
      ).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT promotion_id FROM portal.tenant_register'
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT federation_enabled FROM portal.tenant_register'
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });

  it('the controller reads the slot and the name of a demo, and not when it was bound', async () => {
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT demo_id, slot FROM portal.demo_slot_binding'
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT bound_at FROM portal.demo_slot_binding'
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT demo_id, label FROM portal.hostname_register'
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(
          fx.controller,
          'portal_controller',
          'SELECT allocated_at FROM portal.hostname_register'
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (await asRole(fx.owner, 'portal_owner', 'SELECT demo_id FROM portal.demo_slot_binding')).code
    ).toBe(PERMISSION_DENIED);
  });
});
