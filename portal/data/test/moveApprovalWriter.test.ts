import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { connect } from '../src/db.js';
import { moveApproval } from '../src/schema.js';
import { OwnerDb } from '../src/owner/index.js';
import { MoveApprovalNotLiveError, type MoveApprovalInput } from '../src/owner/moveApproval.js';
import { TENANT_A, createFixture, type Fixture } from './helpers.js';

// The owner login's writes of portal.move_approval. Each runs against real Postgres and is read
// back with the admin login, so the test sees the rows as written, not as the call returned them.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

// An approval in the shape migration 0032 holds: the demo, the consent it rests on, the window.
function moveOf(
  over: Partial<MoveApprovalInput> & Pick<MoveApprovalInput, 'approvalId' | 'requestId'>
): MoveApprovalInput {
  return {
    tenantId: TENANT_A,
    demoId: randomUUID(),
    consentId: randomUUID(),
    consentRecordedAt: new Date('2026-12-20T09:00:00.500Z'),
    consentWordingVersion: 'v1',
    approvedAt: new Date('2026-12-20T10:00:00Z'),
    expiresAt: new Date('2026-12-21T10:00:00Z'),
    signature: null,
    ...over,
  };
}

async function rowsFor(requestId: string): Promise<
  {
    approval_id: string;
    state: string;
    approved_at: Date;
    expires_at: Date;
    signature: string | null;
    consent_recorded_at: Date;
    demo_id: string;
    consent_id: string;
    consent_wording_version: string;
  }[]
> {
  const rows = await connect(fx.admin)
    .select()
    .from(moveApproval)
    .where(eq(moveApproval.requestId, requestId))
    .orderBy(asc(moveApproval.approvedAt), asc(moveApproval.approvalId));
  return rows.map((r) => ({
    approval_id: r.approvalId,
    state: r.state,
    approved_at: r.approvedAt,
    expires_at: r.expiresAt,
    signature: r.signature,
    consent_recorded_at: r.consentRecordedAt,
    demo_id: r.demoId,
    consent_id: r.consentId,
    consent_wording_version: r.consentWordingVersion,
  }));
}

describe('the owner approves a move', () => {
  it('writes the live row with its demo, its consent, the window in whole seconds and the signature', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    const demoId = randomUUID();
    const consentId = randomUUID();
    await owner.recordMoveApproval({
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoId,
      consentId,
      consentRecordedAt: new Date('2026-12-20T09:00:00.789Z'),
      consentWordingVersion: 'v1',
      approvedAt: new Date('2026-12-20T10:00:00.789Z'),
      expiresAt: new Date('2026-12-21T10:00:00.789Z'),
      signature: '-----BEGIN SSH SIGNATURE-----\nsig\n-----END SSH SIGNATURE-----',
    });
    const [row] = await rowsFor(requestId);
    expect(row?.state).toBe('live');
    expect(row?.demo_id).toBe(demoId);
    expect(row?.consent_id).toBe(consentId);
    expect(row?.consent_wording_version).toBe('v1');
    expect(row?.consent_recorded_at.toISOString()).toBe('2026-12-20T09:00:00.000Z');
    expect(row?.approved_at.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(row?.expires_at.toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(row?.signature).toContain('BEGIN SSH SIGNATURE');
  });

  it('writes a null signature where signing is off', async () => {
    const requestId = randomUUID();
    await owner.recordMoveApproval(moveOf({ approvalId: randomUUID(), requestId }));
    const [row] = await rowsFor(requestId);
    expect(row?.signature).toBeNull();
  });

  it('a fresh approval of the same request ends the live one in the same write', async () => {
    const requestId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await owner.recordMoveApproval(moveOf({ approvalId: first, requestId }));
    const ended = await owner.recordMoveApproval(
      moveOf({
        approvalId: second,
        requestId,
        approvedAt: new Date('2026-12-20T11:00:00Z'),
        expiresAt: new Date('2026-12-21T11:00:00Z'),
      })
    );
    expect(ended).toBe(1);
    const rows = await rowsFor(requestId);
    expect(rows.map((r) => [r.approval_id, r.state])).toEqual([
      [first, 'ended'],
      [second, 'live'],
    ]);
  });

  it('a repeated click on the same approval ends nothing and writes nothing again', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    const move = moveOf({
      approvalId,
      requestId,
      approvedAt: new Date('2026-12-20T10:00:00.789Z'),
    });
    await owner.recordMoveApproval(move);
    expect(await owner.recordMoveApproval(move)).toBe(0);
    expect((await rowsFor(requestId)).map((r) => [r.approval_id, r.state])).toEqual([
      [approvalId, 'live'],
    ]);
    // A later approval ends the first; a late repeat of the first then ends nothing.
    const later = moveOf({
      approvalId: randomUUID(),
      requestId,
      approvedAt: new Date('2026-12-20T11:00:00Z'),
      expiresAt: new Date('2026-12-21T11:00:00Z'),
    });
    await owner.recordMoveApproval(later);
    expect(await owner.recordMoveApproval(move)).toBe(0);
    expect((await rowsFor(requestId)).map((r) => [r.approval_id, r.state])).toEqual([
      [approvalId, 'ended'],
      [later.approvalId, 'live'],
    ]);
  });

  it('a refused write changes nothing: the old live approval stays live', async () => {
    const requestId = randomUUID();
    const first = randomUUID();
    await owner.recordMoveApproval(moveOf({ approvalId: first, requestId }));
    // A tenant the register does not hold: the insert is refused after the old row was ended in the same transaction.
    await expect(
      owner.recordMoveApproval(
        moveOf({
          approvalId: randomUUID(),
          requestId,
          tenantId: randomUUID(),
          approvedAt: new Date('2026-12-20T11:00:00Z'),
          expiresAt: new Date('2026-12-21T11:00:00Z'),
        })
      )
    ).rejects.toThrow();
    const rows = await rowsFor(requestId);
    expect(rows.map((r) => r.state)).toEqual(['live']);
    expect(rows[0]?.approval_id).toBe(first);
  });
});

describe('an approval ends', () => {
  it('ends a live approval, and refuses to end one already ended', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    await owner.recordMoveApproval(moveOf({ approvalId, requestId }));
    await owner.endMoveApproval(approvalId);
    const [row] = await rowsFor(requestId);
    expect(row?.state).toBe('ended');
    await expect(owner.endMoveApproval(approvalId)).rejects.toBeInstanceOf(
      MoveApprovalNotLiveError
    );
  });

  it('an approval id that is not in the table is refused, and nothing is written', async () => {
    const before = await connect(fx.admin).$count(moveApproval);
    await expect(owner.endMoveApproval(randomUUID())).rejects.toBeInstanceOf(
      MoveApprovalNotLiveError
    );
    const after = await connect(fx.admin).$count(moveApproval);
    expect(after).toBe(before);
  });
});
