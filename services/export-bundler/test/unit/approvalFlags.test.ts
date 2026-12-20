import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import { approvalFromArgv } from '../../src/containerExport/approval.js';

const base = [
  '--grant-lane',
  'consented',
  '--grant-reference',
  'consent-1',
  '--descriptor',
  '/d.json',
  '--age-recipient',
  'age1x',
  '--requested-by',
  'promotion-controller',
  '--delivered-to',
  'ops1',
  '--dest-dir',
  '/o',
  '--flag-dir',
  '/f',
  '--audit-log',
  '/a',
  '--loopback-port',
  '18123',
  '--erasure-date',
  '2026-12-27',
];
const approval = [
  '--approval-slug',
  'demo-3',
  '--approval-demo-id',
  'demo-uuid-3',
  '--approval-attempt',
  'attempt-0001',
  '--approval-promotion',
  'promo-1',
  '--approval-recipient',
  `age1${'q'.repeat(58)}`,
];

describe('the approval flags, read by the CLI', () => {
  it('reads every field into the binding', () => {
    const opts = parseArgs([...base, ...approval]);
    expect(opts.approval).toEqual({
      demoSlot: 'demo-3',
      demoId: 'demo-uuid-3',
      promotionId: 'promo-1',
      attemptId: 'attempt-0001',
      recipientKey: `age1${'q'.repeat(58)}`,
    });
  });

  it('has no approval when no approval flag is given', () => {
    expect(parseArgs(base).approval).toBeUndefined();
  });

  it.each([
    '--approval-slug',
    '--approval-demo-id',
    '--approval-attempt',
    '--approval-promotion',
    '--approval-recipient',
  ])('refuses when %s is missing', (flag) => {
    const without = approval.filter((_, i) => approval[i - 1] !== flag && approval[i] !== flag);
    expect(() => parseArgs([...base, ...without])).toThrow('missing or empty');
  });

  it('refuses an empty value, and a value that is another flag', () => {
    const empty = approval.map((v, i) => (approval[i - 1] === '--approval-attempt' ? '' : v));
    expect(() => parseArgs([...base, ...empty])).toThrow('missing or empty');
    const flagged = approval.map((v, i) =>
      approval[i - 1] === '--approval-slug' ? '--approval-demo-id' : v
    );
    expect(() => parseArgs([...base, ...flagged])).toThrow('missing or empty');
  });

  it('is refused by the CLI until it is routed to the container, never run on the support path', async () => {
    const { main } = await import('../../src/cli.js');
    const { writeFakeDocker } = await import('../helpers/fakeDocker.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const fake = await writeFakeDocker(mkdtempSync(join(tmpdir(), 'approval-')), {
      versionOutput: '28.0.0',
    });
    await expect(
      main([...base, ...approval], {
        dockerCommand: fake,
        signalTarget: new EventEmitter() as never,
      })
    ).rejects.toThrow('not routed');
  });

  it('reads the flags through the same function the gate uses', () => {
    expect(approvalFromArgv([...approval], (a, n) => a[a.indexOf(`--${n}`) + 1])?.demoSlot).toBe(
      'demo-3'
    );
  });
});
