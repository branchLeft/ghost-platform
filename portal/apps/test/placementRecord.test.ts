import { describe, expect, it } from 'vitest';
import { ClaimRefused, type ClaimInput, type ClaimOutcome } from 'ghost-platform-portal-data/owner';
import {
  MAX_REPORT_BYTES,
  MAX_REPORT_TENANTS,
  ReportRefused,
  parseReport,
  recordPlacement,
  type ClaimSink,
} from '../src/placement/recordPlacement.js';

const A = '6f3c9a1e-2b7d-4e58-8a14-9d0c5b7e2f61';
const B = '7a4d0b2f-3c8e-4f69-9b25-0e1d6c8f3a72';
const entry = (over: Record<string, unknown> = {}) => ({
  tenantId: A,
  slot: 'app-t1-1',
  port: 40000,
  uid: 30000,
  ...over,
});
const report = (tenants: unknown[], over: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, tenants, ...over });

const codeOf = (text: string): string | undefined => {
  try {
    parseReport(text);
    return undefined;
  } catch (e) {
    return e instanceof ReportRefused ? e.code : 'OTHER';
  }
};

describe('reading a report from a host', () => {
  it('reads one object of exactly the fields, as claims', () => {
    expect(
      parseReport(
        report([entry(), entry({ tenantId: B, slot: 'app-t1-2', port: 40004, uid: 30001 })])
      )
    ).toEqual([
      { tenantId: A, slotName: 'app-t1-1', port: 40000, uid: 30000 },
      { tenantId: B, slotName: 'app-t1-2', port: 40004, uid: 30001 },
    ]);
    expect(parseReport(report([]))).toEqual([]);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['an array', '[]'],
    ['null', 'null'],
    ['another version', report([], { version: 2 })],
    ['a version that is text', report([], { version: '1' })],
    ['an extra field on the report', report([], { path: '/etc/passwd' })],
    ['a missing tenants list', JSON.stringify({ version: 1 })],
    ['tenants that are not a list', report([] as never, { tenants: 'x' })],
    ['an extra field on an entry', report([entry({ command: 'rm -rf /' })])],
    ['an entry with a missing field', report([{ tenantId: A, slot: 'a', port: 40000 }])],
    ['an entry that is not an object', report(['x'])],
    ['a tenant twice', report([entry(), entry({ slot: 'app-t1-9' })])],
    ['a prototype key', '{"version":1,"tenants":[],"__proto__":{"x":1}}'],
  ])('refuses %s, and writes nothing', (_name, text) => {
    expect(codeOf(text)).toBe('REPORT_INVALID');
  });

  it.each([
    ['a path', '../../etc/passwd'],
    ['an absolute path', '/usr/bin/id'],
    ['a command', 'a; rm -rf /'],
    ['a substitution', '$(id)'],
    ['a backtick', '`id`'],
    ['a newline', 'a\nb'],
    ['an address', 'http://127.0.0.1/x'],
    ['an empty name', ''],
    ['a name past 128 characters', 'a'.repeat(129)],
  ])('never takes %s as a slot name', (_name, slot) => {
    expect(codeOf(report([entry({ slot })]))).toBe('REPORT_INVALID');
  });

  it.each([
    ['a port that is text', { port: '40000' }],
    ['a port not the first of a block', { port: 40001 }],
    ['a port below the range', { port: 8101 }],
    ['a uid out of range', { uid: 31000 }],
    ['a uid that is text', { uid: '30000' }],
    ['a tenant id with capitals', { tenantId: A.toUpperCase() }],
    ['a tenant id that is a path', { tenantId: '../x' }],
  ])('refuses %s', (_name, change) => {
    expect(codeOf(report([entry(change)]))).toBe('REPORT_INVALID');
  });

  it('refuses a report past the size limit unread, and one with more tenants than it holds', () => {
    expect(codeOf(' '.repeat(MAX_REPORT_BYTES + 1))).toBe('REPORT_TOO_LONG');
    expect(codeOf(report([], { padding: 'x'.repeat(MAX_REPORT_BYTES) }))).toBe('REPORT_TOO_LONG');
    const many = Array.from({ length: MAX_REPORT_TENANTS + 1 }, (_, i) =>
      entry({ tenantId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` })
    );
    expect(codeOf(report(many))).toBe('REPORT_INVALID');
  });
});

class Sink implements ClaimSink {
  readonly seen: ClaimInput[] = [];
  constructor(
    private readonly answer: (claim: ClaimInput) => ClaimOutcome | Error = () => 'recorded'
  ) {}
  async recordClaim(claim: ClaimInput): Promise<ClaimOutcome> {
    this.seen.push(claim);
    const result = this.answer(claim);
    if (result instanceof Error) throw result;
    return result;
  }
}

describe('recording a report', () => {
  const run = async (sink: Sink, text: string | null) => {
    const lines: string[] = [];
    const summary = await recordPlacement({ sink, report: text, log: (l) => lines.push(l) });
    return { summary, lines };
  };

  it('tries nothing for a report it refuses, and says only a fixed code', async () => {
    const sink = new Sink();
    const bad = await run(sink, report([entry({ command: 'x' })]));
    expect(bad.summary).toMatchObject({ accepted: false, recorded: 0 });
    expect(bad.lines).toEqual(['placement: REPORT_INVALID; nothing written']);
    const long = await run(sink, null);
    expect(long.lines).toEqual(['placement: REPORT_TOO_LONG; nothing written']);
    expect(sink.seen).toEqual([]);
  });

  it('counts recorded, unchanged and refused, and the journal holds no id, slot name or number', async () => {
    const sink = new Sink((c) =>
      c.tenantId === A ? 'unchanged' : new ClaimRefused('PORT_DIFFERS')
    );
    const { summary, lines } = await run(
      sink,
      report([entry(), entry({ tenantId: B, slot: 'app-t1-2', port: 40004 })])
    );
    expect(summary).toEqual({
      accepted: true,
      recorded: 0,
      unchanged: 1,
      skipped: 0,
      refused: 1,
      failed: 0,
    });
    const journal = lines.join('\n');
    expect(journal).toContain('refused PORT_DIFFERS');
    for (const secret of [A, B, 'app-t1-1', 'app-t1-2', '40004', '30000']) {
      expect(journal).not.toContain(secret);
    }
  });

  it('skips a tenant the register does not hold yet, quietly and with a clear line, and goes on', async () => {
    const sink = new Sink((c) =>
      c.tenantId === A ? new ClaimRefused('TENANT_UNKNOWN') : 'recorded'
    );
    const { summary, lines } = await run(
      sink,
      report([entry(), entry({ tenantId: B, slot: 'app-t1-2', port: 40004 })])
    );
    expect(summary).toMatchObject({
      accepted: true,
      recorded: 1,
      skipped: 1,
      refused: 0,
      failed: 0,
    });
    expect(lines.join('\n')).toContain('entry 1 skipped TENANT_UNKNOWN: not in the register yet');
    expect(lines.join('\n')).toContain('skipped=1 refused=0');
  });

  it('goes on after a refusal, and stops at a failure of the register, leaving the rest for the next run', async () => {
    const third = '8b5e1c3a-4d9f-4a7a-8c36-1f2e7d9a4b83';
    const sink = new Sink((c) => {
      if (c.tenantId === A) return new ClaimRefused('SLOT_DIFFERS');
      if (c.tenantId === B) return new Error('connection to 10.0.0.1 lost');
      return 'recorded';
    });
    const { summary, lines } = await run(
      sink,
      report([
        entry(),
        entry({ tenantId: B, slot: 'app-t1-2' }),
        entry({ tenantId: third, slot: 'app-t1-3' }),
      ])
    );
    expect(summary).toEqual({
      accepted: true,
      recorded: 0,
      unchanged: 0,
      skipped: 0,
      refused: 1,
      failed: 1,
    });
    expect(sink.seen.map((c) => c.tenantId)).toEqual([A, B]);
    expect(lines.join('\n')).not.toContain('10.0.0.1');
  });
});
