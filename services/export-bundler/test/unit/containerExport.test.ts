import { describe, expect, it, vi } from 'vitest';
import {
  ContainerExportConsentError,
  ContainerExportIncompleteError,
  createContainerExportClient,
} from '../../src/containerExport/client.js';
import {
  checkGate,
  csvCell,
  gateFromArgv,
  identityFromEnv,
  ContainerExportRefusedError,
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
  subscribed: true,
  newsletters: ['news-1'],
  suppressed: false,
  labels: ['vip', 'press'],
  tiers: [{ member_id: 'm1', slug: 'paid', name: 'Paid' }],
  ...over,
});

const grant = { lane: 'consented' as const, reference: 'grant-ref-1' };
const RECIPIENT = `age1${'q'.repeat(58)}`;
const binding = {
  demoSlot: 'demo-1',
  demoId: 'demo-uuid-1',
  promotionId: 'promo-1',
  attemptId: 'attempt-1',
  recipientKey: RECIPIENT,
};
const identity = { slug: 'demo-1', demoId: 'demo-uuid-1' };
const gate = {
  slug: 'demo-1',
  demoId: 'demo-uuid-1',
  promotionId: 'promo-1',
  attemptId: 'attempt-1',
  recipient: RECIPIENT,
};
const approved = { verify: async () => undefined };

function envelopeFor(members: MemberRow[], membersTotal = members.length): ContainerEnvelope {
  return {
    contentJson: '{"db":[]}',
    membersCsv: membersCsvOf(members),
    membersJson: membersJsonOf(members),
    membersTotal,
    membersReport: { read: membersTotal, carried: members.length, suppressed: 0, leftOut: 0 },
    commentsJson: '{"comments":[]}',
    commentsTotal: 0,
    commentReportsJson: '{"reports":[]}',
    commentReportsTotal: 0,
    postAnalyticsCsv: 'post_id,slug\n',
  };
}

describe('the members CSV and list', () => {
  it('writes Ghost members columns in Ghost order, one row per member, quoting what must be', () => {
    const csv = membersCsvOf([
      member(),
      member({
        id: 'm2',
        email: 'b@example.test',
        subscribed: false,
        status: 'comped',
        labels: [],
        tiers: [],
      }),
    ]);
    const [header, first, second] = csv.trim().split('\n');
    expect(header).toBe(MEMBERS_CSV_HEADER.join(','));
    expect(first).toContain('"Ada, Lovelace"');
    expect(first).toContain('"a ""quoted"" note"');
    expect(first).toContain(',true,,'); // subscribed, not comped
    expect(second).toContain(',false,true,'); // unsubscribed, comped
  });

  it('an unsubscribed member is exported as unsubscribed, whatever the email flag says', () => {
    const csv = membersCsvOf([
      member({ id: 'm3', email: 'c@example.test', subscribed: false, email_disabled: 0 }),
    ]);
    const row = csv.trim().split('\n')[1]!;
    expect(row).toContain(',false,');
    expect(row).not.toContain(',true,');
  });

  it('carries each member subscription list, as the bundle requires for every member', () => {
    const list = JSON.parse(membersJsonOf([member({ subscribed: false })])) as {
      members: { subscriptions: unknown; subscribed: boolean }[];
    };
    expect(Array.isArray(list.members[0]?.subscriptions)).toBe(true);
    expect(list.members[0]?.subscribed).toBe(false);
  });

  it('carries each member email and tier slug in the list the bundle reads', () => {
    const list = JSON.parse(membersJsonOf([member()])) as {
      members: { email: string; tiers: { slug: string }[] }[];
    };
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

describe('the container export client, with the approval gate', () => {
  it('refuses with no approval gate, and never runs the container', () => {
    const run = vi.fn(async () => '{}');
    expect(() =>
      createContainerExportClient({ grant, approval: undefined, binding, run, program: 'p' })
    ).toThrow(ContainerExportConsentError);
    expect(run).not.toHaveBeenCalled();
  });

  it('a container run that dies leaves no part behind, and a later try reads again', async () => {
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('container export exited 137');
      return JSON.stringify(envelopeFor([member()]));
    });
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembersCsv('x')).rejects.toThrow('exited 137');
    const csv = await client.fetchMembersCsv('x');
    expect(csv.body.toString('utf8')).toContain('ada@example.test');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a run whose output is cut short is refused, not parsed into a part', async () => {
    const run = vi.fn(async () => '{"contentJson":"{}","membersCsv":"id,email');
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembersCsv('x')).rejects.toThrow();
  });
});

describe('the container export client', () => {
  it('refuses with no support grant, and never runs the container', async () => {
    const run = vi.fn(async () => '{}');
    expect(() =>
      createContainerExportClient({
        grant: undefined,
        approval: approved,
        binding,
        run,
        program: 'p',
      })
    ).toThrow(ContainerExportConsentError);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a grant that does not parse, and never runs the container', () => {
    const run = vi.fn(async () => '{}');
    expect(() =>
      createContainerExportClient({
        grant: { lane: 'nonsense' as never, reference: 'x' },
        approval: approved,
        binding,
        run,
        program: 'p',
      })
    ).toThrow(ContainerExportConsentError);
    expect(() =>
      createContainerExportClient({
        grant: { lane: 'consented', reference: '' },
        approval: approved,
        binding,
        run,
        program: 'p',
      })
    ).toThrow(ContainerExportConsentError);
    expect(run).not.toHaveBeenCalled();
  });

  it('hands the members on as Ghost-shaped files and collections', async () => {
    const run = vi.fn(async () => JSON.stringify(envelopeFor([member()])));
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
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
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembers('https://unused')).rejects.toBeInstanceOf(
      ContainerExportIncompleteError
    );
  });
});

describe('the gate the host passes in', () => {
  it('accepts the gate for this container, with its own identity from the environment', () => {
    expect(
      checkGate(
        gate,
        identityFromEnv({ BRANCHLEFT_DEMO_SLUG: 'demo-1', BRANCHLEFT_DEMO_ID: 'demo-uuid-1' })
      )
    ).toEqual(gate);
  });

  it('refuses a container with no identity of its own', () => {
    expect(() => identityFromEnv({ BRANCHLEFT_DEMO_SLUG: 'demo-1' })).toThrow(
      ContainerExportRefusedError
    );
    expect(() => identityFromEnv({ BRANCHLEFT_DEMO_SLUG: ' ', BRANCHLEFT_DEMO_ID: 'x' })).toThrow(
      'no-container-identity'
    );
  });

  it('refuses a blank slug, promotion, attempt or recipient by name', () => {
    for (const field of ['slug', 'promotionId', 'attemptId', 'recipient'] as const) {
      expect(() => checkGate({ ...gate, [field]: '  ' }, identity)).toThrow('blank-gate-field');
    }
  });

  it('refuses a malformed gate field by name', () => {
    expect(() => checkGate({ ...gate, recipient: 'age1short' }, identity)).toThrow(
      'bad-gate-field'
    );
    expect(() => checkGate({ ...gate, promotionId: 'has space' }, identity)).toThrow(
      'bad-gate-field'
    );
  });

  it('refuses a demo that is not this container, whatever the gate says', () => {
    expect(() => checkGate({ ...gate, slug: 'demo-2' }, identity)).toThrow('foreign-demo');
    expect(() => checkGate({ ...gate, demoId: 'other-uuid' }, identity)).toThrow('foreign-demo');
  });

  it('refuses a gate with a missing or extra field', () => {
    const { recipient: _omitted, ...missing } = gate;
    expect(() => checkGate(missing, identity)).toThrow('bad-gate');
    expect(() => checkGate({ ...gate, extra: 1 }, identity)).toThrow('bad-gate');
  });

  it('reads the gate from the argument list, and refuses one that is absent or not JSON', () => {
    const encoded = Buffer.from(JSON.stringify(gate)).toString('base64');
    expect(gateFromArgv(['node', '-', '--container-export', '--gate', encoded])).toEqual(gate);
    expect(() => gateFromArgv(['node', '-'])).toThrow('no-gate');
    expect(() => gateFromArgv(['node', '--gate', Buffer.from('{nope').toString('base64')])).toThrow(
      'bad-gate'
    );
  });

  it('hands the runner the gate built from the binding, with the one recipient', async () => {
    const run = vi.fn(async () => JSON.stringify(envelopeFor([member()])));
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await client.fetchMembersCsv('x');
    expect(run).toHaveBeenCalledWith('p', gate);
  });
});

describe('members a demo may hold', () => {
  it('carries each newsletter a member is on, not one flag', () => {
    const list = JSON.parse(membersJsonOf([member({ newsletters: ['news-1', 'news-2'] })])) as {
      members: { subscriptions: { newsletter: { id: string } }[] }[];
    };
    expect(list.members[0]?.subscriptions.map((s) => s.newsletter.id)).toEqual([
      'news-1',
      'news-2',
    ]);
  });

  it('carries a suppressed member on no newsletter, unsubscribed', () => {
    const row = membersCsvOf([
      member({ suppressed: true, subscribed: false, newsletters: [], email_disabled: 1 }),
    ])
      .trim()
      .split('\n')[1]!;
    expect(row).toContain(',false,');
    const list = JSON.parse(
      membersJsonOf([
        member({ suppressed: true, subscribed: false, newsletters: [], email_disabled: 1 }),
      ])
    ) as { members: { subscriptions: unknown[] }[] };
    expect(list.members[0]?.subscriptions).toEqual([]);
  });
});

describe('the members report and the one definition of the gate', () => {
  it('refuses a report whose counts do not add up', async () => {
    const report = { read: 2, carried: 1, suppressed: 0, leftOut: 0 };
    const run = vi.fn(async () =>
      JSON.stringify({ ...envelopeFor([member()], 2), membersReport: report })
    );
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembersCsv('x')).rejects.toThrow(ContainerExportIncompleteError);
  });

  it('refuses an envelope with no report at all', async () => {
    const { membersReport: _absent, ...bare } = envelopeFor([member()]);
    const run = vi.fn(async () => JSON.stringify(bare));
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembersCsv('x')).rejects.toThrow(ContainerExportIncompleteError);
  });

  it('accepts a report that adds up, with suppressed members inside the carried ones', async () => {
    const run = vi.fn(async () =>
      JSON.stringify(
        envelopeFor([member({ suppressed: true, subscribed: false, newsletters: [] })])
      )
    );
    const client = createContainerExportClient({
      grant,
      approval: approved,
      binding,
      run,
      program: 'p',
    });
    await expect(client.fetchMembersCsv('x')).resolves.toBeDefined();
  });

  it('holds the gate fields of the program equal to the one definition in approval.ts', async () => {
    const { GATE_KEYS } = await import('../../src/containerExport/program.js');
    const { GATE_FIELD_NAMES } = await import('../../src/containerExport/approval.js');
    expect([...GATE_KEYS]).toEqual([...GATE_FIELD_NAMES]);
  });
});
