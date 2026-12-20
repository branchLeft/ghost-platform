import { describe, expect, it, vi } from 'vitest';
import {
  ContainerExportConsentError,
  ContainerExportIncompleteError,
  createContainerExportClient,
} from '../../src/containerExport/client.js';
import {
  csvCell,
  membersCsvOf,
  membersJsonOf,
  MEMBERS_CSV_HEADER,
  type ContainerEnvelope,
  type MemberRow,
} from '../../src/containerExport/program.js';

const member = (over: Partial<MemberRow> = {}): MemberRow => ({
  id: 'm1',
  email: 'ada@example.test',
  name: 'Ada, Lovelace',
  note: 'a "quoted" note',
  status: 'free',
  email_disabled: 0,
  created_at: '2026-01-02T03:04:05Z',
  stripe_customer_id: null,
  labels: ['vip', 'press'],
  tiers: [{ member_id: 'm1', slug: 'paid', name: 'Paid' }],
  ...over,
});

const grant = { lane: 'consented' as const, reference: 'grant-ref-1' };

function envelopeFor(members: MemberRow[], membersTotal = members.length): ContainerEnvelope {
  return {
    contentJson: '{"db":[]}',
    membersCsv: membersCsvOf(members),
    membersJson: membersJsonOf(members),
    membersTotal,
    commentsJson: '{"comments":[]}',
    commentsTotal: 0,
    commentReportsJson: '{"reports":[]}',
    commentReportsTotal: 0,
    postAnalyticsCsv: 'post_id,slug\n',
  };
}

describe('the members CSV and list', () => {
  it('writes Ghost members columns in Ghost order, one row per member, quoting what must be', () => {
    const csv = membersCsvOf([member(), member({ id: 'm2', email: 'b@example.test', email_disabled: 1, status: 'comped', labels: [], tiers: [] })]);
    const [header, first, second] = csv.trim().split('\n');
    expect(header).toBe(MEMBERS_CSV_HEADER.join(','));
    expect(first).toContain('"Ada, Lovelace"');
    expect(first).toContain('"a ""quoted"" note"');
    expect(first).toContain(',true,,'); // subscribed, not comped
    expect(second).toContain(',false,true,'); // unsubscribed, comped
  });

  it('carries each member email and tier slug in the list the bundle reads', () => {
    const list = JSON.parse(membersJsonOf([member()])) as { members: { email: string; tiers: { slug: string }[] }[] };
    expect(list.members[0]?.email).toBe('ada@example.test');
    expect(list.members[0]?.tiers[0]?.slug).toBe('paid');
  });

  it('quotes a cell only when it holds a comma, quote or line break', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell(null)).toBe('');
  });
});

describe('the container export client', () => {
  it('refuses with no support grant, and never runs the container', async () => {
    const run = vi.fn(async () => '{}');
    expect(() => createContainerExportClient({ grant: undefined, run, program: 'p' })).toThrow(
      ContainerExportConsentError
    );
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a grant that does not parse, and never runs the container', () => {
    const run = vi.fn(async () => '{}');
    expect(() =>
      createContainerExportClient({ grant: { lane: 'nonsense' as never, reference: 'x' }, run, program: 'p' })
    ).toThrow(ContainerExportConsentError);
    expect(() =>
      createContainerExportClient({ grant: { lane: 'consented', reference: '' }, run, program: 'p' })
    ).toThrow(ContainerExportConsentError);
    expect(run).not.toHaveBeenCalled();
  });

  it('hands the members on as Ghost-shaped files and collections', async () => {
    const run = vi.fn(async () => JSON.stringify(envelopeFor([member()])));
    const client = createContainerExportClient({ grant, run, program: 'p' });
    const csv = await client.fetchMembersCsv('https://unused');
    expect(csv.filename).toBe('members.csv');
    expect(csv.body.toString('utf8')).toContain('ada@example.test');
    const members = await client.fetchMembers('https://unused');
    expect(members.total).toBe(1);
    expect(members.items).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('SABOTAGE: a member missing from the list is refused, not handed on as complete', async () => {
    // The database holds two members; the list holds one. The count says so.
    const short = envelopeFor([member()], 2);
    const run = vi.fn(async () => JSON.stringify(short));
    const client = createContainerExportClient({ grant, run, program: 'p' });
    await expect(client.fetchMembers('https://unused')).rejects.toBeInstanceOf(
      ContainerExportIncompleteError
    );
  });
});
