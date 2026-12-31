import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { and, desc, eq } from 'drizzle-orm';
import { pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, enterRole, type PortalRole, type Tx } from '../src/db.js';
import {
  controllerFact,
  demoRequest,
  demoSlotBinding,
  hostnameRegister,
  moveApproval,
  tenantRegister,
} from '../src/schema.js';
import { createFixture, newAccount, type Fixture } from './helpers.js';

// What each login may do with the approvals of a move and the controller's marks, and
// what nobody may. Every role runs its statements under SET LOCAL ROLE, because the test
// logins are NOINHERIT. A refused statement changes nothing; the test checks the rows too.
//
// Statements are written through the ORM. Two things are not: TRUNCATE, which the ORM has no
// form for (kept as SQL, listed in the report), and the column-limited views below, which
// name exactly the columns a login is granted, because an ORM insert names every column of
// the table it is given.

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

class Rollback extends Error {}

type Outcome<T> = { code?: string; value?: T };

/** The SQLSTATE of the database's own error, under the ORM's wrapper. */
function sqlState(error: unknown): string | undefined {
  let current = error as { code?: unknown; cause?: unknown } | undefined;
  while (current !== undefined && current !== null) {
    if (typeof current.code === 'string') return current.code;
    current = current.cause as { code?: unknown; cause?: unknown } | undefined;
  }
  return undefined;
}

/**
 * Work as `role` in one transaction, committed when it returns. Returns its value, or the SQLSTATE
 * it was refused with; a refusal rolls the whole transaction back.
 */
async function asRole<T>(
  pool: pg.Pool,
  role: PortalRole,
  work: (tx: Tx) => PromiseLike<T>
): Promise<Outcome<T>> {
  try {
    const value = await connect(pool).transaction(async (tx) => {
      await enterRole(tx, role);
      return work(tx);
    });
    return { value };
  } catch (error) {
    return { code: sqlState(error) };
  }
}

/**
 * The controller's writes to the marks: the columns its login is granted to insert, which are the
 * columns its program names. The shipped table has two more, which the database fills.
 */
const controllerWrites = pgSchema('portal').table('controller_fact', {
  kind: text('kind'),
  requestId: uuid('request_id'),
  approvalId: uuid('approval_id'),
  step: text('step'),
  reason: text('reason'),
  hostname: text('hostname'),
});
/** The same view with the fact's time named, which the controller may not choose. */
const controllerWritesWithTime = pgSchema('portal').table('controller_fact', {
  kind: text('kind'),
  hostname: text('hostname'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }),
});
/** The same view with the fact's id named, which the controller may not choose. */
const controllerWritesWithId = pgSchema('portal').table('controller_fact', {
  factId: uuid('fact_id'),
  kind: text('kind'),
  hostname: text('hostname'),
});

/** Writes a live approval as the owner login would, for a tenant of its own. */
async function liveApproval(
  overrides: { approvedAt?: Date; expiresAt?: Date; consentAt?: Date } = {}
): Promise<{ requestId: string; approvalId: string; tenantId: string; code?: string }> {
  const tenantId = randomUUID();
  const demoId = randomUUID();
  await fx.adminDb.insert(demoRequest).values({
    demoId,
    verifiedSubject: `s-${demoId}`,
    verifiedAddress: `a-${demoId.slice(0, 8)}@example.invalid`,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: false,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  const accountId = await newAccount(fx.adminDb, `org-${tenantId}`);
  await fx.adminDb
    .insert(tenantRegister)
    .values({ tenantId, zitadelOrgId: `org-${tenantId}`, kind: 'REAL', accountId, demoId });
  const requestId = randomUUID();
  const approvalId = randomUUID();
  const written = await asRole(fx.owner, 'portal_owner', (tx) =>
    tx.insert(moveApproval).values({
      approvalId,
      requestId,
      tenantId,
      demoId,
      consentId: randomUUID(),
      consentRecordedAt: overrides.consentAt ?? new Date('2026-12-21T09:00:00Z'),
      consentWordingVersion: 'words-1',
      approvedAt: overrides.approvedAt ?? new Date('2026-12-21T10:00:00Z'),
      expiresAt: overrides.expiresAt ?? new Date('2026-12-22T10:00:00Z'),
      signature: 'sig-text',
      state: 'live',
    })
  );
  return {
    requestId,
    approvalId,
    tenantId,
    ...(written.code === undefined ? {} : { code: written.code }),
  };
}

/** The demo the register names for a tenant, read as the owner's console reads it. */
async function demoOfTenant(tenantId: string): Promise<string> {
  const [row] = await fx.adminDb
    .select({ demoId: tenantRegister.demoId })
    .from(tenantRegister)
    .where(eq(tenantRegister.tenantId, tenantId));
  if (row?.demoId === null || row?.demoId === undefined) throw new Error('no demo for the tenant');
  return row.demoId;
}

const failedMark = (
  requestId: string,
  approvalId: string,
  step: string,
  reason: string
): Promise<{ code?: string }> =>
  asRole(fx.controller, 'portal_controller', (tx) =>
    tx.insert(controllerWrites).values({ kind: 'failed', requestId, approvalId, step, reason })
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
    const sameRow = and(eq(moveApproval.approvalId, approvalId));
    // Each column the owner is not granted to change: an update that names it is refused.
    const changes: ((tx: Tx) => PromiseLike<unknown>)[] = [
      (tx) => tx.update(moveApproval).set({ signature: moveApproval.signature }).where(sameRow),
      (tx) => tx.update(moveApproval).set({ approvedAt: moveApproval.approvedAt }).where(sameRow),
      (tx) => tx.update(moveApproval).set({ expiresAt: moveApproval.expiresAt }).where(sameRow),
      (tx) =>
        tx
          .update(moveApproval)
          .set({ consentWordingVersion: moveApproval.consentWordingVersion })
          .where(sameRow),
      (tx) => tx.update(moveApproval).set({ demoId: moveApproval.demoId }).where(sameRow),
      (tx) => tx.update(moveApproval).set({ consentId: moveApproval.consentId }).where(sameRow),
      (tx) =>
        tx
          .update(moveApproval)
          .set({ consentRecordedAt: moveApproval.consentRecordedAt })
          .where(sameRow),
      (tx) => tx.update(moveApproval).set({ requestId: moveApproval.requestId }).where(sameRow),
      (tx) => tx.update(moveApproval).set({ tenantId: moveApproval.tenantId }).where(sameRow),
      (tx) => tx.update(moveApproval).set({ approvalId: moveApproval.approvalId }).where(sameRow),
    ];
    for (const change of changes) {
      expect((await asRole(fx.owner, 'portal_owner', change)).code).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx.update(moveApproval).set({ state: 'ended' }).where(sameRow)
        )
      ).code
    ).toBeUndefined();
    // An ended approval is final: it does not go live again, and nobody deletes it.
    const revive = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx.update(moveApproval).set({ state: 'live' }).where(sameRow)
    );
    expect(revive.code).toBe(CHECK_VIOLATION);
    expect(
      (await asRole(fx.owner, 'portal_owner', (tx) => tx.delete(moveApproval).where(sameRow))).code
    ).toBe(PERMISSION_DENIED);
    const state = await fx.adminDb
      .select({ state: moveApproval.state })
      .from(moveApproval)
      .where(eq(moveApproval.approvalId, approvalId));
    expect(state).toEqual([{ state: 'ended' }]);
  });

  it("not even the database's owner changes, deletes or truncates an approval or a fact", async () => {
    const { requestId, approvalId } = await liveApproval();
    await failedMark(requestId, approvalId, 'import-promotion', 'import-not-passed');
    const refused = async (attempt: () => PromiseLike<unknown>): Promise<string | undefined> => {
      try {
        await attempt();
        return undefined;
      } catch (error) {
        return sqlState(error);
      }
    };
    // The database's owner runs each write in a rolled-back transaction, so a refused or accepted
    // statement changes nothing that the next one sees.
    const asAdminInRollback =
      (work: (tx: Tx) => PromiseLike<unknown>): (() => PromiseLike<unknown>) =>
      () =>
        fx.adminDb.transaction(async (tx) => {
          await work(tx);
          throw new Rollback();
        });
    expect(await refused(asAdminInRollback((tx) => tx.delete(moveApproval)))).toBe(CHECK_VIOLATION);
    expect(
      await refused(asAdminInRollback((tx) => tx.update(moveApproval).set({ signature: 'x' })))
    ).toBe(CHECK_VIOLATION);
    expect(await refused(() => fx.admin.query('TRUNCATE portal.move_approval'))).toBe(
      CHECK_VIOLATION
    );
    expect(await refused(asAdminInRollback((tx) => tx.delete(controllerFact)))).toBe(
      CHECK_VIOLATION
    );
    expect(
      await refused(
        asAdminInRollback((tx) => tx.update(controllerFact).set({ kind: 'name_withdrawn' }))
      )
    ).toBe(CHECK_VIOLATION);
    expect(await refused(() => fx.admin.query('TRUNCATE portal.controller_fact'))).toBe(
      CHECK_VIOLATION
    );
  });

  it('a request holds one live approval; a fresh one needs the old one ended', async () => {
    const { requestId, tenantId } = await liveApproval();
    const demoId = await demoOfTenant(tenantId);
    const second = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx.insert(moveApproval).values({
        approvalId: randomUUID(),
        requestId,
        tenantId,
        demoId,
        consentId: randomUUID(),
        consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
        consentWordingVersion: 'w',
        approvedAt: new Date('2026-12-21T10:00:00Z'),
        expiresAt: new Date('2026-12-22T10:00:00Z'),
        state: 'live',
      })
    );
    expect(second.code).toBe(UNIQUE_VIOLATION);
  });

  it('times are whole seconds, the expiry is within 24 hours of the approval, and the consent came first', async () => {
    expect((await liveApproval({ approvedAt: new Date('2026-12-21T10:00:00.500Z') })).code).toBe(
      CHECK_VIOLATION
    );
    expect((await liveApproval({ expiresAt: new Date('2026-12-22T10:00:01Z') })).code).toBe(
      CHECK_VIOLATION
    );
    expect((await liveApproval({ expiresAt: new Date('2026-12-21T10:00:00Z') })).code).toBe(
      CHECK_VIOLATION
    );
    expect((await liveApproval({ consentAt: new Date('2026-12-21T10:00:01Z') })).code).toBe(
      CHECK_VIOLATION
    );
    expect(
      (await liveApproval({ expiresAt: new Date('2026-12-22T09:59:59Z') })).code
    ).toBeUndefined();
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
    await asRole(fx.owner, 'portal_owner', (tx) =>
      tx.update(moveApproval).set({ state: 'ended' }).where(eq(moveApproval.approvalId, approvalId))
    );
    const ended = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(controllerWrites).values({ kind: 'promoted', requestId, approvalId })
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
    await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(controllerWrites).values({ kind: 'promoted', requestId, approvalId })
    );
    await asRole(fx.owner, 'portal_owner', (tx) =>
      tx.update(moveApproval).set({ state: 'ended' }).where(eq(moveApproval.approvalId, approvalId))
    );
    const demoId = await demoOfTenant(tenantId);
    const fresh = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx.insert(moveApproval).values({
        approvalId: randomUUID(),
        requestId,
        tenantId,
        demoId,
        consentId: randomUUID(),
        consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
        consentWordingVersion: 'w',
        approvedAt: new Date('2026-12-21T10:00:00Z'),
        expiresAt: new Date('2026-12-22T10:00:00Z'),
        state: 'live',
      })
    );
    expect(fresh.code).toBe(CHECK_VIOLATION);
  });

  it("the controller inserts by column: it cannot choose a fact's id or time, and cannot change or delete", async () => {
    const withTime = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(controllerWritesWithTime).values({
        kind: 'name_published',
        hostname: 'abc',
        recordedAt: new Date('2000-01-01T00:00:00Z'),
      })
    );
    const withId = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .insert(controllerWritesWithId)
        .values({ factId: randomUUID(), kind: 'name_published', hostname: 'abc' })
    );
    const update = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.update(controllerFact).set({ kind: 'name_withdrawn' })
    );
    const remove = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.delete(controllerFact)
    );
    const other = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(demoSlotBinding).values({ demoId: randomUUID(), slot: 0 })
    );
    expect([withTime.code, withId.code, update.code, remove.code, other.code]).toEqual(
      Array(5).fill(PERMISSION_DENIED)
    );
  });

  it('a name fact carries a host name and nothing else; a mark carries no host name', async () => {
    const label = `n${randomUUID().slice(0, 8)}`;
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.insert(controllerWrites).values({ kind: 'name_published', hostname: label })
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.insert(controllerWrites).values({ kind: 'name_published', hostname: 'Not A Name' })
        )
      ).code
    ).toBe(CHECK_VIOLATION);
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.insert(controllerWrites).values({ kind: 'name_withdrawn' })
        )
      ).code
    ).toBe(CHECK_VIOLATION);
    const latest = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .select({ kind: controllerFact.kind })
        .from(controllerFact)
        .where(eq(controllerFact.hostname, label))
        .orderBy(desc(controllerFact.recordedAt), desc(controllerFact.factId))
        .limit(1)
    );
    expect(latest.value).toEqual([{ kind: 'name_published' }]);
  });
});

describe('the columns each login reads and writes', () => {
  it('the lifecycle worker reads the two columns that map a request to its demo, and writes nothing here', async () => {
    const { requestId } = await liveApproval();
    const mapped = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .select({ requestId: moveApproval.requestId, demoId: moveApproval.demoId })
        .from(moveApproval)
        .where(eq(moveApproval.requestId, requestId))
    );
    expect(mapped.value).toHaveLength(1);
    // The reminder sweep's candidate read is granted the state column too (0055); nothing else of the approval is.
    const withState = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .select({ state: moveApproval.state })
        .from(moveApproval)
        .where(eq(moveApproval.requestId, requestId))
    );
    expect(withState.code).toBeUndefined();
    expect(withState.value).toHaveLength(1);
    // Each other column of the approvals the worker is not granted: a read that names it is refused.
    const unreadable: ((tx: Tx) => PromiseLike<unknown>)[] = [
      (tx) => tx.select({ signature: moveApproval.signature }).from(moveApproval),
      (tx) => tx.select({ tenantId: moveApproval.tenantId }).from(moveApproval),
      (tx) => tx.select({ consentId: moveApproval.consentId }).from(moveApproval),
      (tx) => tx.select({ approvedAt: moveApproval.approvedAt }).from(moveApproval),
    ];
    for (const read of unreadable) {
      expect((await asRole(fx.provisioner, 'portal_provisioner', read)).code).toBe(
        PERMISSION_DENIED
      );
    }
    expect(
      (
        await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
          tx
            .select({
              factId: controllerFact.factId,
              kind: controllerFact.kind,
              requestId: controllerFact.requestId,
              hostname: controllerFact.hostname,
              recordedAt: controllerFact.recordedAt,
            })
            .from(controllerFact)
        )
      ).code
    ).toBeUndefined();
    const unreadableMarks: ((tx: Tx) => PromiseLike<unknown>)[] = [
      (tx) => tx.select({ step: controllerFact.step }).from(controllerFact),
      (tx) => tx.select({ reason: controllerFact.reason }).from(controllerFact),
      (tx) => tx.select({ approvalId: controllerFact.approvalId }).from(controllerFact),
    ];
    for (const read of unreadableMarks) {
      expect((await asRole(fx.provisioner, 'portal_provisioner', read)).code).toBe(
        PERMISSION_DENIED
      );
    }
    expect(
      (
        await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
          tx.insert(controllerFact).values({ kind: 'name_published', hostname: 'abc' })
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });

  it('the controller cannot write an approval, and reads neither the tenant nor a step it does not use', async () => {
    const insert = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(moveApproval).values({
        approvalId: randomUUID(),
        requestId: randomUUID(),
        tenantId: randomUUID(),
        demoId: randomUUID(),
        consentId: randomUUID(),
        consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
        consentWordingVersion: 'w',
        approvedAt: new Date('2026-12-21T10:00:00Z'),
        expiresAt: new Date('2026-12-22T10:00:00Z'),
        state: 'live',
      })
    );
    const update = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.update(moveApproval).set({ state: 'ended' })
    );
    const tenant = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.select({ tenantId: moveApproval.tenantId }).from(moveApproval)
    );
    const step = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.select({ step: controllerFact.step }).from(controllerFact)
    );
    expect([insert.code, update.code, tenant.code, step.code]).toEqual(
      Array(4).fill(PERMISSION_DENIED)
    );
  });

  it("the owner reads a failure's step and reason, but no host name, and no other table of the move", async () => {
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx
            .select({
              kind: controllerFact.kind,
              requestId: controllerFact.requestId,
              approvalId: controllerFact.approvalId,
              step: controllerFact.step,
              reason: controllerFact.reason,
            })
            .from(controllerFact)
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx.select({ hostname: controllerFact.hostname }).from(controllerFact)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx.insert(controllerFact).values({ kind: 'name_published', hostname: 'abc' })
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx.select({ signature: moveApproval.signature }).from(moveApproval)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });
});

describe('the register names a promotion once', () => {
  it('the owner sets promotion_id for an approved request of the tenant, once; nobody else writes it', async () => {
    const { requestId, tenantId } = await liveApproval();
    const stranger = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx
        .update(tenantRegister)
        .set({ promotionId: randomUUID() })
        .where(eq(tenantRegister.tenantId, tenantId))
    );
    expect(stranger.code).toBe(CHECK_VIOLATION);
    const setOnce = (): Promise<Outcome<unknown>> =>
      asRole(fx.owner, 'portal_owner', (tx) =>
        tx
          .update(tenantRegister)
          .set({ promotionId: requestId })
          .where(eq(tenantRegister.tenantId, tenantId))
      );
    expect((await setOnce()).code).toBeUndefined();
    expect((await setOnce()).code).toBeUndefined();
    const other = await liveApproval();
    const another = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx
        .update(tenantRegister)
        .set({ promotionId: other.requestId })
        .where(eq(tenantRegister.tenantId, tenantId))
    );
    expect(another.code).toBe(CHECK_VIOLATION);
    const elsewhere = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx
        .update(tenantRegister)
        .set({ promotionId: other.requestId })
        .where(eq(tenantRegister.tenantId, randomUUID()))
        .returning({ tenantId: tenantRegister.tenantId })
    );
    expect(elsewhere.value).toEqual([]);
    for (const [pool, role] of [
      [fx.controller, 'portal_controller'],
      [fx.provisioner, 'portal_provisioner'],
    ] as const) {
      expect(
        (await asRole(pool, role, (tx) => tx.update(tenantRegister).set({ promotionId: null })))
          .code
      ).toBe(PERMISSION_DENIED);
    }
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.select({ promotionId: tenantRegister.promotionId }).from(tenantRegister)
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.select({ federationEnabled: tenantRegister.federationEnabled }).from(tenantRegister)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });

  it('the controller reads the slot and the name of a demo, and not when it was bound', async () => {
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx
            .select({ demoId: demoSlotBinding.demoId, slot: demoSlotBinding.slot })
            .from(demoSlotBinding)
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.select({ boundAt: demoSlotBinding.boundAt }).from(demoSlotBinding)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx
            .select({ demoId: hostnameRegister.demoId, label: hostnameRegister.label })
            .from(hostnameRegister)
        )
      ).code
    ).toBeUndefined();
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.select({ allocatedAt: hostnameRegister.allocatedAt }).from(hostnameRegister)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
    expect(
      (
        await asRole(fx.owner, 'portal_owner', (tx) =>
          tx.select({ demoId: demoSlotBinding.demoId }).from(demoSlotBinding)
        )
      ).code
    ).toBe(PERMISSION_DENIED);
  });
});
