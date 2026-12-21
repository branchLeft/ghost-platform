import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { connect } from '../src/db.js';
import { moveApproval } from '../src/schema.js';
import { OwnerDb } from '../src/owner/index.js';
import { MoveApprovalNotLiveError } from '../src/owner/moveApproval.js';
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

async function rowsFor(requestId: string): Promise<
  {
    approval_id: string;
    state: string;
    approved_at: Date;
    signature: string | null;
    consent_recorded_at: Date | null;
  }[]
> {
  const rows = await connect(fx.admin)
    .select()
    .from(moveApproval)
    .where(eq(moveApproval.requestId, requestId))
    .orderBy(asc(moveApproval.recordedAt), asc(moveApproval.approvalId));
  return rows.map((r) => ({
    approval_id: r.approvalId,
    state: r.state,
    approved_at: r.approvedAt,
    signature: r.signature,
    consent_recorded_at: r.consentRecordedAt,
  }));
}

describe('the owner approves a move', () => {
  it('writes the live row with the approval time in whole seconds and the signature', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    await owner.recordMoveApproval({
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoName: 'demo-one',
      approvedAt: new Date('2026-12-20T10:00:00.789Z'),
      signature: '-----BEGIN SSH SIGNATURE-----\nsig\n-----END SSH SIGNATURE-----',
    });
    const [row] = await rowsFor(requestId);
    expect(row?.state).toBe('live');
    expect(row?.approved_at.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(row?.signature).toContain('BEGIN SSH SIGNATURE');
  });

  it('writes a null signature where signing is off', async () => {
    const requestId = randomUUID();
    await owner.recordMoveApproval({
      approvalId: randomUUID(),
      requestId,
      tenantId: TENANT_A,
      demoName: 'demo-two',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
    const [row] = await rowsFor(requestId);
    expect(row?.signature).toBeNull();
  });

  it('a fresh approval of the same request ends the live one in the same write', async () => {
    const requestId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await owner.recordMoveApproval({
      approvalId: first,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
    const ended = await owner.recordMoveApproval({
      approvalId: second,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T11:00:00Z'),
      signature: null,
    });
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
    const move = {
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoName: 'demo-one',
      approvedAt: new Date('2026-12-20T10:00:00.789Z'),
      signature: null,
    };
    await owner.recordMoveApproval(move);
    expect(await owner.recordMoveApproval(move)).toBe(0);
    expect((await rowsFor(requestId)).map((r) => [r.approval_id, r.state])).toEqual([
      [approvalId, 'live'],
    ]);
    // A later approval ends the first; a late repeat of the first then ends nothing.
    const later = {
      ...move,
      approvalId: randomUUID(),
      approvedAt: new Date('2026-12-20T11:00:00Z'),
    };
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
    await owner.recordMoveApproval({
      approvalId: first,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
    // A tenant the register does not hold: the insert is refused after the old row was ended in the same transaction.
    await expect(
      owner.recordMoveApproval({
        approvalId: randomUUID(),
        requestId,
        tenantId: randomUUID(),
        demoName: 'd',
        approvedAt: new Date('2026-12-20T11:00:00Z'),
        signature: null,
      })
    ).rejects.toThrow();
    const rows = await rowsFor(requestId);
    expect(rows.map((r) => r.state)).toEqual(['live']);
    expect(rows[0]?.approval_id).toBe(first);
  });
});

describe('the customer asks again, and the approval ends', () => {
  it('records consent on a live approval', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    await owner.recordMoveApproval({
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
    await owner.recordMoveConsent(approvalId, new Date('2026-12-20T12:00:00.4Z'));
    const [row] = await rowsFor(requestId);
    expect(row?.consent_recorded_at?.toISOString()).toBe('2026-12-20T12:00:00.000Z');
  });

  it('refuses consent on an ended approval and changes nothing', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    await owner.recordMoveApproval({
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
    await owner.endMoveApproval(approvalId);
    await expect(owner.recordMoveConsent(approvalId, new Date())).rejects.toBeInstanceOf(
      MoveApprovalNotLiveError
    );
    const [row] = await rowsFor(requestId);
    expect(row?.consent_recorded_at).toBeNull();
    expect(row?.state).toBe('ended');
  });

  it('ends a live approval, and refuses to end one already ended', async () => {
    const requestId = randomUUID();
    const approvalId = randomUUID();
    await owner.recordMoveApproval({
      approvalId,
      requestId,
      tenantId: TENANT_A,
      demoName: 'd',
      approvedAt: new Date('2026-12-20T10:00:00Z'),
      signature: null,
    });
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
    await expect(owner.recordMoveConsent(randomUUID(), new Date())).rejects.toBeInstanceOf(
      MoveApprovalNotLiveError
    );
    const after = await connect(fx.admin).$count(moveApproval);
    expect(after).toBe(before);
  });
});
