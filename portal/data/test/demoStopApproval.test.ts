import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisionerDb } from '../src/provisioner/index.js';
import { OwnerDb } from '../src/owner/index.js';
import type { MoveApprovalInput } from '../src/owner/moveApproval.js';
import { demoStateEvent, demoStopRequest, moveApproval } from '../src/schema.js';
import { createFixture, rootMessage, signUpFromTrial, type Fixture } from './helpers.js';
import { attemptAgainstDemoLock } from './demoStopLock.js';

// A move approval and the owner's stop exclude each other: the trigger
// move_approval_stop_guard and claimStop share one advisory lock per demo.

let fx: Fixture;
let provisioner: ProvisionerDb;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** A LIVE demo of a real tenant, on slot `slot`, with the tenant's name and paid state set by the product's own writers. */
async function trial(slot: number, name: string): Promise<{ tenantId: string; demoId: string }> {
  return signUpFromTrial(fx, slot, name);
}

/** Puts the demo on the owner's stop table, as the owner's console does. */
async function askStop(demoId: string): Promise<void> {
  await fx.adminDb.insert(demoStopRequest).values({ demoId });
}

/** Writes one live move approval for the demo, straight into the table: the trigger is what is under test. */
async function approve(tenantId: string, demoId: string, requestId = randomUUID()): Promise<void> {
  await fx.adminDb.insert(moveApproval).values({
    approvalId: randomUUID(),
    requestId,
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date('2026-12-20T09:00:00Z'),
    consentWordingVersion: 'v1',
    approvedAt: new Date('2026-12-20T10:00:00Z'),
    expiresAt: new Date('2026-12-21T10:00:00Z'),
    signature: null,
    state: 'live',
  });
}

/**
 * A renewal of the request's approval, written the way the product writes one: the owner's writer
 * ends the request's live approval and inserts the new one in the same transaction.
 */
function renewalOf(tenantId: string, demoId: string, requestId: string): MoveApprovalInput {
  return {
    approvalId: randomUUID(),
    requestId,
    tenantId,
    demoId,
    consentId: randomUUID(),
    consentRecordedAt: new Date('2026-12-22T09:00:00Z'),
    consentWordingVersion: 'v1',
    approvedAt: new Date('2026-12-22T10:00:00Z'),
    expiresAt: new Date('2026-12-23T10:00:00Z'),
    signature: null,
  };
}

describe('a move approval and the owner stop exclude each other', () => {
  it('refuses an approval for a demo whose stop was claimed', async () => {
    const { tenantId, demoId } = await trial(0, 'stop-claimed-first');
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, '0')).toBe(true);
    // The database's own message, under the ORM's wrapper.
    const refusal = await approve(tenantId, demoId).then(() => 'approved', rootMessage);
    expect(refusal).toMatch(/has a stop/);
  });

  it('accepts a renewed approval for a demo whose stop came after its first approval', async () => {
    const { tenantId, demoId } = await trial(5, 'renewed-after-stop');
    const requestId = randomUUID();
    await approve(tenantId, demoId, requestId);
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, '5')).toBe(false);
    const renewal = await owner
      .recordMoveApproval(renewalOf(tenantId, demoId, requestId))
      .then((ended) => ({ ended }), rootMessage);
    expect(
      renewal,
      'the trigger must accept a renewed approval once the demo has an earlier approval, though it has a stop'
    ).toEqual({ ended: 1 });
  });

  it('still refuses an approval for a KILLED demo, even one that had an earlier approval', async () => {
    const { tenantId, demoId } = await trial(1, 'killed-after-approval');
    const requestId = randomUUID();
    await approve(tenantId, demoId, requestId);
    const latest = await provisioner.currentState(demoId);
    if (latest === undefined) throw new Error('the trial has no state event');
    // markKilled refuses a demo with an approval, so the KILLED event is written straight into the table.
    await fx.adminDb.insert(demoStateEvent).values({
      demoId,
      sequence: latest.sequence + 1,
      previousSequence: latest.sequence,
      fromState: latest.toState,
      toState: 'KILLED',
      extensionDays: 0,
    });
    const refusal = await owner
      .recordMoveApproval(renewalOf(tenantId, demoId, requestId))
      .then(() => 'approved', rootMessage);
    expect(refusal).toMatch(/has a stop/);
  });

  it('refuses a claim for a demo that already has a move approval', async () => {
    const { tenantId, demoId } = await trial(1, 'approved-first');
    await approve(tenantId, demoId);
    await askStop(demoId);
    expect(await provisioner.claimStop(demoId, '1')).toBe(false);
  });

  it('lets no two concurrent sessions both succeed: one stop claim and one approval for the same demo', async () => {
    const { tenantId, demoId } = await trial(2, 'concurrent');
    await askStop(demoId);
    const [claim, approval] = await Promise.allSettled([
      provisioner.claimStop(demoId, '2'),
      approve(tenantId, demoId),
    ]);
    const claimed = claim.status === 'fulfilled' && claim.value === true;
    const approved = approval.status === 'fulfilled';
    expect(claimed && approved).toBe(false);
  });

  it('holds an approval insert while another session holds the demo lock, then lets it through', async () => {
    const { tenantId, demoId } = await trial(3, 'lock-approval');
    const attempt = await attemptAgainstDemoLock(fx.adminDb, demoId, () =>
      approve(tenantId, demoId)
    );
    expect(attempt.settledWhileHeld, 'the approval insert must wait for the demo lock').toBe(false);
    expect(
      attempt.outcome.status,
      'the approval insert must settle once the lock is released'
    ).toBe('fulfilled');
  });

  it('holds a stop claim while another session holds the demo lock, then lets it through', async () => {
    const { demoId } = await trial(4, 'lock-claim');
    await askStop(demoId);
    const attempt = await attemptAgainstDemoLock(fx.adminDb, demoId, () =>
      provisioner.claimStop(demoId, '4')
    );
    expect(attempt.settledWhileHeld, 'claimStop must wait for the demo lock').toBe(false);
    expect(attempt.outcome, 'claimStop must settle once the lock is released').toEqual({
      status: 'fulfilled',
      value: true,
    });
  });

  it('grants no role EXECUTE on the guard function', async () => {
    const roles = [
      'portal_owner',
      'portal_provisioner',
      'portal_tenant',
      'portal_prospect',
      'portal_controller',
    ];
    for (const role of roles) {
      const rows = await fx.adminDb.execute<{ granted: boolean }>(
        sql`select has_function_privilege(${role}, 'portal.move_approval_stop_guard()', 'EXECUTE') as granted`
      );
      expect(rows.rows[0]?.granted, role).toBe(false);
    }
  });
});
