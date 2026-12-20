import { describe, expect, it } from 'vitest';
import { MoveWithoutNameError, moveRecorder, type MoveWriter } from '../src/console/moveRecord.js';

// The console's move writer. The database is a fake that records what it was asked to write; the
// real writes are tested against Postgres in the portal data package.

const MOVE = {
  approvalId: '11111111-1111-4111-8111-111111111111',
  requestId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
  demoId: '44444444-4444-4444-8444-444444444444',
  approvedAt: '2026-12-20T10:00:00.789Z',
};

function fakeWriter(label: string | null, refuse?: Error): { db: MoveWriter; written: unknown[] } {
  const written: unknown[] = [];
  const db: MoveWriter = {
    demoHostname: async () => label,
    recordMoveApproval: async (input) => {
      if (refuse !== undefined) throw refuse;
      written.push(input);
      return 0;
    },
  };
  return { db, written };
}

describe('the console writes an approved move', () => {
  it('writes the row under the demo label, passing the approval time through for the writer to cut', async () => {
    const { db, written } = fakeWriter('demo-label');
    await moveRecorder(db)(MOVE);
    expect(written).toHaveLength(1);
    const [row] = written as {
      demoName: string;
      approvedAt: Date;
      approvalId: string;
      requestId: string;
      tenantId: string;
    }[];
    expect(row?.demoName).toBe('demo-label');
    expect(row?.approvedAt.toISOString()).toBe('2026-12-20T10:00:00.789Z');
    expect(row?.approvalId).toBe(MOVE.approvalId);
    expect(row?.requestId).toBe(MOVE.requestId);
    expect(row?.tenantId).toBe(MOVE.tenantId);
  });

  it('writes no signature: the approve answer does not carry one, and none is passed on', async () => {
    const { db, written } = fakeWriter('demo-label');
    const result = await moveRecorder(db)(MOVE);
    expect(result).toBeUndefined();
    expect((written[0] as { signature: unknown }).signature).toBeNull();
  });

  it('refuses a demo with no label, and writes nothing', async () => {
    const { db, written } = fakeWriter(null);
    await expect(moveRecorder(db)(MOVE)).rejects.toBeInstanceOf(MoveWithoutNameError);
    expect(written).toHaveLength(0);
  });

  it('a refused write raises, so the approval is not shown as made', async () => {
    const { db } = fakeWriter('demo-label', new Error('the database refused'));
    await expect(moveRecorder(db)(MOVE)).rejects.toThrow('the database refused');
  });
});
