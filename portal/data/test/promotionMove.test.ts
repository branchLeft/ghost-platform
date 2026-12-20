import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, getTableColumns, isNotNull } from 'drizzle-orm';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bind, connect, enterRole, type PortalRole, type Tx } from '../src/db.js';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { ProspectDb } from '../src/prospect/index.js';
import {
  controllerFact,
  demoSlotBinding,
  hostnameRegister,
  hostnameRetirement,
  moveApproval,
  tenantRegister,
} from '../src/schema.js';
import { createFixture, type Fixture } from './helpers.js';

// One move, played start to finish against a real database that the repository's
// migrations built, with the real logins and nothing else: the customer asks, the
// owner approves, the controller reads what was approved, a first attempt fails, the
// owner approves again, the second attempt succeeds and writes PROMOTED once, and the
// lifecycle worker reads the marks, retires the demo's name and frees the slot.
//
// Each statement is the one its program runs, written through the ORM; every login runs
// under SET LOCAL ROLE because the test logins are NOINHERIT. A refused statement changes
// nothing: the transaction it is in is rolled back.

let fx: Fixture;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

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
  work: (tx: Tx) => Promise<T>
): Promise<Outcome<T>> {
  try {
    const value = await connect(pool).transaction(async (tx) => {
      await enterRole(tx, role);
      return work(tx);
    });
    return { value };
  } catch (error) {
    if (process.env['DBG'])
      console.log(
        'DBG',
        (error as Error).message,
        JSON.stringify((error as { cause?: unknown }).cause ?? {}).slice(0, 300)
      );
    return { code: sqlState(error) };
  }
}

const PERMISSION_DENIED = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

/** Whole seconds, as the portal signs them. */
const wholeSecond = (at: Date): string => `${at.toISOString().slice(0, 19)}Z`;
const HOUR = 3_600_000;
/** The shipped rows hold whole seconds only; the portal truncates before it signs. */
const wholeSecondDate = (at: Date): Date => new Date(Math.floor(at.getTime() / 1000) * 1000);

/**
 * The controller's own view of controller_fact: the columns its login is granted to write, which
 * are the columns its program names. The shipped table has two more (the fact id and the time),
 * which the database fills; an ORM insert names every column of the table it is given.
 */
const controllerWrites = pgSchema('portal').table('controller_fact', {
  kind: text('kind'),
  requestId: uuid('request_id'),
  approvalId: uuid('approval_id'),
  step: text('step'),
  reason: text('reason'),
  hostname: text('hostname'),
});
const SIGNATURE = '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----';

interface Consent {
  readonly id: string;
  readonly recordedAt: Date;
  readonly wordingVersion: string;
}

interface Approval {
  readonly approvalId: string;
  readonly requestId: string;
  readonly tenantId: string;
  readonly demoId: string;
  readonly consent: Consent;
  readonly approvedAt: Date;
  readonly expiresAt: Date;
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
    approvedAt: wholeSecondDate(approvedAt),
    expiresAt: wholeSecondDate(new Date(approvedAt.getTime() + 24 * HOUR)),
    signature: SIGNATURE,
  };
}

/**
 * The portal's approval, as the owner login writes it in one transaction: the request's live
 * approval ends, the new one is written, and the tenant's register row names the promotion.
 * Returns the ids of the approvals it ended.
 */
function approve(a: Approval): Promise<Outcome<{ approvalId: string }[]>> {
  return asRole(fx.owner, 'portal_owner', async (tx) => {
    const ended = await tx
      .update(moveApproval)
      .set({ state: 'ended' })
      .where(and(eq(moveApproval.requestId, a.requestId), eq(moveApproval.state, 'live')))
      .returning({ approvalId: moveApproval.approvalId });
    await tx.insert(moveApproval).values({
      approvalId: a.approvalId,
      requestId: a.requestId,
      tenantId: a.tenantId,
      demoId: a.demoId,
      consentId: a.consent.id,
      consentRecordedAt: wholeSecondDate(a.consent.recordedAt),
      consentWordingVersion: a.consent.wordingVersion,
      approvedAt: a.approvedAt,
      expiresAt: a.expiresAt,
      signature: a.signature,
      state: 'live',
    });
    await tx
      .update(tenantRegister)
      .set({ promotionId: a.requestId })
      .where(eq(tenantRegister.tenantId, a.tenantId));
    return ended;
  });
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
  const read = await asRole(fx.owner, 'portal_owner', (tx) =>
    tx
      .select({ tenantId: tenantRegister.tenantId, demoId: tenantRegister.demoId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantName, name))
  );
  expect(read.code).toBeUndefined();
  const rows = read.value ?? [];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.demoId).toBe(demoId);
  return { demoId, tenantId: rows[0]?.tenantId ?? '', label };
}

/** The controller's reads of an approval's facts, as the controller login may read them. */
function marksOf(
  requestId: string
): Promise<Outcome<{ kind: string; approvalId: string | null }[]>> {
  return asRole(fx.controller, 'portal_controller', (tx) =>
    tx
      .select({ kind: controllerFact.kind, approvalId: controllerFact.approvalId })
      .from(controllerFact)
      .where(eq(controllerFact.requestId, requestId))
      .orderBy(asc(controllerFact.kind))
  );
}

describe("the whole move of a demo to a customer's own site", () => {
  it('asks, approves, fails once, approves again, succeeds once, and the worker closes the demo', async () => {
    const { demoId, tenantId, label } = await signedUpDemo(2, 'moved-site');
    const requestId = randomUUID();
    const start = new Date('2026-12-21T10:00:00.700Z');

    // 1. The customer asks. The consent (id, time, version of the words) is the portal's own.
    const firstConsent: Consent = {
      id: randomUUID(),
      recordedAt: new Date(start.getTime() - HOUR),
      wordingVersion: 'move-words-3',
    };

    // 2. The owner approves, once, in the console's transaction. The demo's id is the one the
    // console login read from the tenant's register row (the sign-up put it there).
    const first = approvalOf(requestId, tenantId, demoId, firstConsent, start);
    expect((await approve(first)).code).toBeUndefined();

    // 3. The controller reads the approved facts, every column it needs, as they were signed.
    const live = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .select({
          approvalId: moveApproval.approvalId,
          requestId: moveApproval.requestId,
          demoId: moveApproval.demoId,
          consentId: moveApproval.consentId,
          consentWordingVersion: moveApproval.consentWordingVersion,
          signature: moveApproval.signature,
          state: moveApproval.state,
          consentRecordedAt: moveApproval.consentRecordedAt,
          approvedAt: moveApproval.approvedAt,
          expiresAt: moveApproval.expiresAt,
        })
        .from(moveApproval)
        .where(and(eq(moveApproval.requestId, requestId), eq(moveApproval.state, 'live')))
    );
    expect(live.code).toBeUndefined();
    expect(
      live.value?.map((row) => ({
        ...row,
        consentRecordedAt: wholeSecond(row.consentRecordedAt),
        approvedAt: wholeSecond(row.approvedAt),
        expiresAt: wholeSecond(row.expiresAt),
      }))
    ).toEqual([
      {
        approvalId: first.approvalId,
        requestId,
        demoId,
        consentId: firstConsent.id,
        consentWordingVersion: 'move-words-3',
        signature: first.signature,
        state: 'live',
        consentRecordedAt: wholeSecond(firstConsent.recordedAt),
        approvedAt: '2026-12-21T10:00:00Z',
        expiresAt: '2026-12-22T10:00:00Z',
      },
    ]);
    const promotion = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .select({ promotionId: tenantRegister.promotionId, tenantName: tenantRegister.tenantName })
        .from(tenantRegister)
        .where(eq(tenantRegister.tenantId, tenantId))
    );
    expect(promotion.value).toEqual([{ promotionId: requestId, tenantName: 'moved-site' }]);
    const demo = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .select({ slot: demoSlotBinding.slot, label: hostnameRegister.label })
        .from(demoSlotBinding)
        .innerJoin(hostnameRegister, eq(hostnameRegister.demoId, demoSlotBinding.demoId))
        .where(eq(demoSlotBinding.demoId, demoId))
    );
    expect(demo.value).toEqual([{ slot: 2, label }]);
    expect((await marksOf(requestId)).value).toEqual([]);

    // 4. The first attempt fails, with the controller's own step and reason words.
    const failed = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(controllerWrites).values({
        kind: 'failed',
        requestId,
        approvalId: first.approvalId,
        step: 'import-promotion',
        reason: 'import-not-passed',
      })
    );
    expect(failed.code).toBeUndefined();
    expect((await marksOf(requestId)).value).toEqual([
      { kind: 'failed', approvalId: first.approvalId },
    ]);

    // 5. The owner's login reads why, and approves again: a new row under a new id.
    const why = await asRole(fx.owner, 'portal_owner', (tx) =>
      tx
        .select({
          kind: controllerFact.kind,
          step: controllerFact.step,
          reason: controllerFact.reason,
        })
        .from(controllerFact)
        .where(eq(controllerFact.approvalId, first.approvalId))
    );
    expect(why.value).toEqual([
      { kind: 'failed', step: 'import-promotion', reason: 'import-not-passed' },
    ]);
    const asked = new Date(start.getTime() + 2 * HOUR);
    const second = approvalOf(
      requestId,
      tenantId,
      demoId,
      {
        id: randomUUID(),
        recordedAt: new Date(asked.getTime() - HOUR),
        wordingVersion: 'move-words-4',
      },
      asked
    );
    const reapproved = await approve(second);
    expect(reapproved.code).toBeUndefined();
    expect(reapproved.value).toEqual([{ approvalId: first.approvalId }]);

    // 6. The controller sees the new approval live, and the old one ended with its failure.
    const states = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .select({
          approvalId: moveApproval.approvalId,
          state: moveApproval.state,
          consentWordingVersion: moveApproval.consentWordingVersion,
        })
        .from(moveApproval)
        .where(eq(moveApproval.requestId, requestId))
        .orderBy(asc(moveApproval.approvedAt))
    );
    expect(states.value).toEqual([
      { approvalId: first.approvalId, state: 'ended', consentWordingVersion: 'move-words-3' },
      { approvalId: second.approvalId, state: 'live', consentWordingVersion: 'move-words-4' },
    ]);

    // 7. The second attempt succeeds. The controller records the names, then PROMOTED, once.
    const names = await asRole(fx.controller, 'portal_controller', async (tx) => {
      await tx.insert(controllerWrites).values({ kind: 'name_published', hostname: 'moved-site' });
      await tx.insert(controllerWrites).values({ kind: 'name_withdrawn', hostname: label });
    });
    expect(names.code).toBeUndefined();
    const promoted = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .insert(controllerWrites)
        .values({ kind: 'promoted', requestId, approvalId: second.approvalId })
    );
    expect(promoted.code).toBeUndefined();
    const again = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .insert(controllerWrites)
        .values({ kind: 'promoted', requestId, approvalId: second.approvalId })
    );
    expect([UNIQUE_VIOLATION, CHECK_VIOLATION]).toContain(again.code);
    expect((await marksOf(requestId)).value).toEqual([
      { kind: 'failed', approvalId: first.approvalId },
      { kind: 'promoted', approvalId: second.approvalId },
    ]);
    // The controller cannot read the time the facts were recorded in, nor choose it.
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx.select({ recordedAt: controllerFact.recordedAt }).from(controllerFact)
        )
      ).code
    ).toBe(PERMISSION_DENIED);

    // 8. The lifecycle worker reads the marks and the demo each names, then closes the demo.
    const toClose = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .selectDistinct({ requestId: controllerFact.requestId, demoId: moveApproval.demoId })
        .from(controllerFact)
        .innerJoin(moveApproval, eq(moveApproval.requestId, controllerFact.requestId))
        .where(eq(controllerFact.kind, 'promoted'))
    );
    expect(toClose.value).toEqual([{ requestId, demoId }]);
    const nameStates = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .selectDistinctOn([controllerFact.hostname], {
          hostname: controllerFact.hostname,
          kind: controllerFact.kind,
        })
        .from(controllerFact)
        .where(isNotNull(controllerFact.hostname))
        .orderBy(asc(controllerFact.hostname), controllerFact.recordedAt, controllerFact.factId)
    );
    expect(nameStates.value).toEqual(
      expect.arrayContaining([
        { hostname: 'moved-site', kind: 'name_published' },
        { hostname: label, kind: 'name_withdrawn' },
      ])
    );
    expect(await provisioner.boundSlot(demoId)).toBe(2);
    expect(await provisioner.hostname(demoId)).toBe(label);
    await provisioner.transition(demoId, 'PROMOTED');
    await provisioner.retireHostname(label);
    const holders = await asRole(fx.provisioner, 'portal_provisioner', (tx) =>
      tx
        .select({ demoId: demoSlotBinding.demoId })
        .from(demoSlotBinding)
        .where(eq(demoSlotBinding.slot, 2))
    );
    expect(holders.value).toEqual([{ demoId }]);
    const retired = await connect(fx.admin)
      .select({ label: hostnameRetirement.label })
      .from(hostnameRetirement)
      .where(eq(hostnameRetirement.label, label));
    expect(retired).toEqual([{ label }]);
    expect((await provisioner.currentState(demoId))?.toState).toBe('PROMOTED');

    // Nothing was lost or made twice: two approvals (one ended), one failed mark, one PROMOTED.
    const approvals = await connect(fx.admin)
      .select({ state: moveApproval.state })
      .from(moveApproval)
      .where(eq(moveApproval.requestId, requestId));
    const marks = await connect(fx.admin)
      .select({ kind: controllerFact.kind })
      .from(controllerFact)
      .where(eq(controllerFact.requestId, requestId));
    expect({
      approvals: approvals.length,
      live: approvals.filter((row) => row.state === 'live').length,
      failed: marks.filter((row) => row.kind === 'failed').length,
      promoted: marks.filter((row) => row.kind === 'promoted').length,
    }).toEqual({ approvals: 2, live: 1, failed: 1, promoted: 1 });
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
        recordedAt: new Date('2026-12-21T09:00:00Z'),
        wordingVersion: 'move-words-3',
      },
      new Date('2026-12-21T10:00:00Z')
    );
    expect((await approve(a)).code).toBeUndefined();
    // The customer's role holds no privilege on either table, on any column it can name: each
    // read or write the grants must refuse is attempted through the ORM, and refused.
    const attempts: ((tx: Tx) => PromiseLike<unknown>)[] = [
      (tx) =>
        tx.insert(moveApproval).values({
          approvalId: randomUUID(),
          requestId: randomUUID(),
          tenantId,
          demoId,
          consentId: randomUUID(),
          consentRecordedAt: new Date('2026-12-21T09:00:00Z'),
          consentWordingVersion: 'w',
          approvedAt: new Date('2026-12-21T10:00:00Z'),
          expiresAt: new Date('2026-12-22T10:00:00Z'),
          state: 'live',
        }),
      (tx) => tx.insert(controllerFact).values({ kind: 'failed' }),
      (tx) => tx.update(moveApproval).set({ state: 'ended' }),
      (tx) => tx.update(controllerFact).set({ hostname: 'x' }),
      (tx) => tx.delete(moveApproval),
      (tx) => tx.delete(controllerFact),
    ];
    // Every column of both tables, read and written one at a time: none is granted to the customer.
    for (const table of [moveApproval, controllerFact]) {
      for (const [key, column] of Object.entries(getTableColumns(table))) {
        attempts.push((tx) => tx.select({ value: column }).from(table));
        attempts.push((tx) => tx.update(table).set({ [key]: column }));
      }
    }
    for (const attempt of attempts) {
      const refused = await asRole(fx.tenant, 'portal_tenant', async (tx) => {
        // The tenant's policies read the tenant the session is bound to; the grant refusal is the point.
        await bind(tx, 'portal.tenant_id', tenantId);
        return attempt(tx);
      });
      expect(refused.code).toBe(PERMISSION_DENIED);
    }
    const bystander = await signedUpDemo(5, 'bystander-site');
    const own = await connect(fx.admin)
      .select({ promotionId: tenantRegister.promotionId })
      .from(tenantRegister)
      .where(eq(tenantRegister.tenantId, bystander.tenantId));
    expect(own).toEqual([{ promotionId: null }]);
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
        recordedAt: new Date('2026-12-21T09:00:00Z'),
        wordingVersion: 'move-words-3',
      },
      new Date('2026-12-21T10:00:00Z')
    );
    expect((await approve(a)).code).toBeUndefined();
    const other = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx
        .insert(controllerWrites)
        .values({ kind: 'promoted', requestId: randomUUID(), approvalId: a.approvalId })
    );
    expect(other.code).toBe(CHECK_VIOLATION);
    expect(
      (
        await asRole(fx.controller, 'portal_controller', (tx) =>
          tx
            .insert(controllerWrites)
            .values({ kind: 'promoted', requestId, approvalId: a.approvalId })
        )
      ).code
    ).toBeUndefined();
    const late = await asRole(fx.controller, 'portal_controller', (tx) =>
      tx.insert(controllerWrites).values({
        kind: 'failed',
        requestId,
        approvalId: a.approvalId,
        step: 'record-promoted',
        reason: 'step-failed',
      })
    );
    expect(late.code).toBeDefined();
    const failedMarks = await connect(fx.admin)
      .select({ n: count() })
      .from(controllerFact)
      .where(and(eq(controllerFact.requestId, requestId), eq(controllerFact.kind, 'failed')));
    expect(failedMarks).toEqual([{ n: 0 }]);
  });
});
