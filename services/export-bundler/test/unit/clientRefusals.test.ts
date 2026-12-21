import { describe, expect, it, vi } from 'vitest';
import {
  checkMembersReport,
  ContainerExportIncompleteError,
  createContainerExportClient,
} from '../../src/containerExport/client.js';

// What the caller of the container export sees when the envelope from the container is incomplete,
// or a count does not add up. Each refusal names the part, and nothing is written for it.

const RECIPIENT = `age1${'q'.repeat(58)}`;
const grant = { lane: 'consented' as const, reference: 'grant-ref-1' };
const binding = {
  demoSlot: 'demo-1',
  demoId: 'demo-uuid-1',
  promotionId: 'promo-1',
  attemptId: 'attempt-1',
  recipientKey: RECIPIENT,
};
const approved = { verify: async () => undefined };

function envelope(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contentJson: '{"db":[]}',
    membersCsv: 'id,email\n',
    membersJson: JSON.stringify({ members: [] }),
    membersTotal: 0,
    membersReport: { read: 0, carried: 0, suppressed: 0, leftOut: 0 },
    commentsJson: JSON.stringify({ comments: [] }),
    commentsTotal: 0,
    commentReportsJson: JSON.stringify({ reports: [] }),
    commentReportsTotal: 0,
    postAnalyticsCsv: 'post_id,slug\n',
    ...over,
  };
}

function clientReturning(output: unknown) {
  const run = vi.fn(async () => JSON.stringify(output));
  return createContainerExportClient({ grant, approval: approved, binding, run, program: 'p' });
}

describe('the members report is checked before any part is written', () => {
  it('refuses an absent report, and a report with a count that is not a number', () => {
    expect(() => checkMembersReport(undefined, 2)).toThrow(ContainerExportIncompleteError);
    expect(() =>
      checkMembersReport({ read: 2, carried: '2', suppressed: 0, leftOut: 0 }, 2)
    ).toThrow('members-report: read 0 rows of 2 the database holds');
  });

  it('refuses a report whose read count is not the rows the database holds', () => {
    expect(() => checkMembersReport({ read: 3, carried: 3, suppressed: 0, leftOut: 0 }, 2)).toThrow(
      'members-report: read 3 rows of 3 the database holds'
    );
  });

  it('refuses a report whose carried and left-out counts do not add up to what was read', () => {
    expect(() => checkMembersReport({ read: 2, carried: 1, suppressed: 0, leftOut: 0 }, 2)).toThrow(
      'members-report: read 1 rows of 2 the database holds'
    );
  });

  it('refuses more suppressed members than carried ones', () => {
    expect(() => checkMembersReport({ read: 2, carried: 2, suppressed: 3, leftOut: 0 }, 2)).toThrow(
      'members-report'
    );
  });

  it('accepts a report whose counts add up', () => {
    expect(() =>
      checkMembersReport({ read: 2, carried: 1, suppressed: 1, leftOut: 1 }, 2)
    ).not.toThrow();
  });
});

describe('the envelope from the container is refused part by part, and a short part is not written', () => {
  it('refuses an envelope with no members CSV, and names the missing part', async () => {
    const { membersCsv: _omit, ...withoutCsv } = envelope();
    await expect(clientReturning(withoutCsv).fetchMembersCsv('x')).rejects.toThrow(
      'container envelope has no membersCsv'
    );
  });

  it('refuses an envelope whose total is not a number', async () => {
    await expect(
      clientReturning(envelope({ membersTotal: '2' })).fetchMembers('x')
    ).rejects.toThrow('container envelope has no membersTotal');
  });

  it('refuses a members part that is not a list', async () => {
    await expect(
      clientReturning(envelope({ membersJson: JSON.stringify({ members: 'x' }) })).fetchMembers('x')
    ).rejects.toThrow('container envelope: members is not a list');
  });

  it('refuses a members list shorter than the total the database holds', async () => {
    await expect(
      clientReturning(
        envelope({ membersJson: JSON.stringify({ members: [] }), membersTotal: 2 })
      ).fetchMembers('x')
    ).rejects.toThrow(ContainerExportIncompleteError);
  });

  it('refuses a comments list shorter than the total the database holds', async () => {
    await expect(
      clientReturning(
        envelope({ commentsJson: JSON.stringify({ comments: [] }), commentsTotal: 1 })
      ).fetchComments('x')
    ).rejects.toThrow('comments: read 0 rows of 1 the database holds');
  });

  it('hands the caller the comment reports for its own comment only', async () => {
    const reports = [
      { id: 'r1', comment_id: 'c1', member_id: 'm1' },
      { id: 'r2', comment_id: 'c2', member_id: 'm2' },
    ];
    const client = clientReturning(
      envelope({ commentReportsJson: JSON.stringify({ reports }), commentReportsTotal: 2 })
    );
    const mine = await client.fetchCommentReports('x', 'c1');
    expect(mine).toEqual({ items: [reports[0]], total: 1 });
  });

  it('hands the caller no comment reports when the envelope holds none at all', async () => {
    const client = clientReturning(envelope({ commentReportsJson: '{}', commentReportsTotal: 0 }));
    expect(await client.fetchCommentReports('x', 'c1')).toEqual({ items: [], total: 0 });
  });
});
