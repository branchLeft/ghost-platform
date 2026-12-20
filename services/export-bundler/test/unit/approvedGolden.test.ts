import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli.js';

// The golden command line is the bundler's one approved-export command line, pinned as the
// `CommandLine` test of shared-infra's export_bundler (shared-infra#1689), which runs the real
// build_approved_argv. The demo host's test checks that same line by this hash, so a change on
// either side fails in both repositories.
const GOLDEN = fileURLToPath(new URL('./fixtures/approved_argv.golden.json', import.meta.url));
const GOLDEN_SHA256 = 'ac931337ad078f160963f6d5ca97009f606a866b21d7ad109d05f63622de38dd';

const RECIPIENT = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';

describe('the golden approved command line', () => {
  const bytes = readFileSync(GOLDEN);
  const argv = JSON.parse(bytes.toString('utf8')) as string[];

  it('is the file the demo host checks, by hash', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(GOLDEN_SHA256);
  });

  it('reads every value into the field it is meant for', () => {
    const opts = parseArgs(argv);
    expect(opts.grant).toEqual({ lane: 'consented', reference: 'consent/2026-12-19#4' });
    expect(opts.descriptorPath).toBe('/root/export-bundler-state/demo-3.descriptor.json');
    expect(opts.ageRecipient).toBe(RECIPIENT);
    expect(opts.promotionRecipient).toBe(RECIPIENT);
    expect(opts.requestedBy).toBe('promotion-controller');
    expect(opts.deliveredTo).toBe('ops1');
    expect(opts.destDir).toBe('/root/export-bundler-state/out');
    expect(opts.flagDir).toBe('/root/export-bundler-state/flags');
    expect(opts.auditLogPath).toBe('/root/export-bundler-state/audit.jsonl');
    expect(opts.loopbackPort).toBe(4006);
    expect(opts.erasureDate).toBe('2026-12-27');
    expect(opts.carryMediaFiles).toBe(true);
    expect(opts.liveColour).toBe('a');
    expect(opts.liveHostname).toBe('slot3.example.test');
    expect(opts.stackDir).toBeUndefined();
    expect(opts.secretsEnv).toBeUndefined();
    expect(opts.imageEnv).toBeUndefined();
  });

  it('reads the approval the demo check signed, field for field', () => {
    const { approval } = parseArgs(argv);
    expect(approval).toEqual({
      demoSlot: 'demo-3',
      demoId: '6f1c2a9e-3b4d-4e8f-9a0b-1c2d3e4f5a6b',
      promotionId: 'promo-2026-12-20a',
      attemptId: 'attempt-0001',
      recipientKey: RECIPIENT,
    });
  });
});
