import { describe, expect, it } from 'vitest';
import {
  MoveWithoutConsentError,
  moveRecorder,
  type MoveWriter,
} from '../src/console/moveRecord.js';

// The console's move writer. The database is a fake that records what it was asked to write; the
// real writes are tested against Postgres in the portal data package.

const MOVE = {
  approvalId: '11111111-1111-4111-8111-111111111111',
  requestId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
  demoId: '44444444-4444-4444-8444-444444444444',
  consent: {
    id: '55555555-5555-4555-8555-555555555555',
    recordedAt: '2026-12-20T09:00:00.123Z',
    wordingVersion: 'v1',
  },
  approvedAt: '2026-12-20T10:00:00.789Z',
};

type Written = {
  approvalId: string;
  requestId: string;
  tenantId: string;
  demoId: string;
  consentId: string;
  consentRecordedAt: Date;
  consentWordingVersion: string;
  approvedAt: Date;
  expiresAt: Date;
  signature: string | null;
};

function fakeWriter(refuse?: Error): { db: MoveWriter; written: Written[] } {
  const written: Written[] = [];
  const db: MoveWriter = {
    recordMoveApproval: async (input) => {
      if (refuse !== undefined) throw refuse;
      written.push(input);
      return 0;
    },
  };
  return { db, written };
}

describe('the console writes an approved move', () => {
  it('writes the demo, the consent and the approval window, passing the times through for the writer to cut', async () => {
    const { db, written } = fakeWriter();
    await moveRecorder(db)(MOVE);
    expect(written).toHaveLength(1);
    const [row] = written;
    expect(row?.demoId).toBe(MOVE.demoId);
    expect(row?.consentId).toBe(MOVE.consent.id);
    expect(row?.consentRecordedAt.toISOString()).toBe('2026-12-20T09:00:00.123Z');
    expect(row?.consentWordingVersion).toBe('v1');
    expect(row?.approvedAt.toISOString()).toBe('2026-12-20T10:00:00.789Z');
    expect(row?.expiresAt.toISOString()).toBe('2026-12-21T10:00:00.789Z');
    expect(row?.approvalId).toBe(MOVE.approvalId);
    expect(row?.requestId).toBe(MOVE.requestId);
    expect(row?.tenantId).toBe(MOVE.tenantId);
  });

  it('writes no signature: the approve answer does not carry one, and none is passed on', async () => {
    const { db, written } = fakeWriter();
    const result = await moveRecorder(db)(MOVE);
    expect(result).toBeUndefined();
    expect(written[0]?.signature).toBeNull();
  });

  it('refuses a request with no consent, and writes nothing', async () => {
    const { db, written } = fakeWriter();
    await expect(moveRecorder(db)({ ...MOVE, consent: null })).rejects.toBeInstanceOf(
      MoveWithoutConsentError
    );
    expect(written).toHaveLength(0);
  });

  it('a refused write raises, so the approval is not shown as made', async () => {
    const { db } = fakeWriter(new Error('the database refused'));
    await expect(moveRecorder(db)(MOVE)).rejects.toThrow('the database refused');
  });
});
