import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.ts';
import type { CliIo } from '../src/cli.ts';
import { goesBackToFromProof } from '../src/goesBackTo.ts';
import { readReleaseRecord, signRecord } from '../src/envelope.ts';
import { checkRecord, encodePayload } from '../src/record.ts';
import {
  RECORD,
  RECORD_KEY,
  TENANT_DIGEST,
  newKeyPair,
  payloadOf,
  tamperPayload,
} from './helpers.ts';

const keys = newKeyPair();
const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const OLD_DIGEST = `sha256:${'c'.repeat(64)}`;
const root = mkdtempSync(join(tmpdir(), 'release-record-goes-back-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A report as `rollback-proof/cli.mjs run` writes it: the fields the writer reads. */
function proofReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 3,
    outcome: 'accepted',
    ok: true,
    warnings: [],
    old: { ref: `ghost:6.78.0-alpine@${OLD_DIGEST}` },
    new: { ref: `ghost-tenant:6.66.0@${TENANT_DIGEST}` },
    ...overrides,
  };
}

let seq = 0;
function reportFile(content: unknown): string {
  seq += 1;
  const file = join(root, `report-${seq}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

function signArgs(outDir: string, reports: string[], switchOn = true): string[] {
  const args = [
    'sign',
    '--ghost-version',
    'v6.66.0',
    '--image',
    `ghost-tenant=${TENANT_DIGEST}`,
    '--image',
    `drain-sidecar=sha256:${'b'.repeat(64)}`,
    '--release-notes-url',
    'https://github.com/TryGhost/Ghost/releases/tag/v6.66.0',
    '--accepted-at',
    '2026-12-03T10:15:00Z',
    '--out-dir',
    outDir,
  ];
  for (const report of reports) args.push('--rollback-report', report);
  if (switchOn) args.push('--write-goes-back-to');
  return args;
}

/** Runs the writer with the proof's verifier answering `exit`; returns the signed text and the output. */
function sign(reports: string[], exit: number | undefined, dir: string, switchOn = true) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    verifyProof: () => exit,
  };
  const code = runCli(
    signArgs(dir, reports, switchOn),
    { RELEASE_RECORD_SIGNING_KEY: privatePem },
    io
  );
  const file = out.find((l) => l.startsWith('file='))?.slice('file='.length);
  const text = file === undefined ? '' : readFileSync(file, 'utf8');
  return { code, out, err, text };
}

describe('the writer names the digests a clean proof of this tenant image proves', () => {
  it('fills goesBackTo from an accepted proof, and the signed record says so', () => {
    const dir = join(root, 'filled');
    const result = sign([reportFile(proofReport())], 0, dir);
    expect(result.code).toBe(0);
    const read = readReleaseRecord(result.text, {
      trustedKeys: [keys.publicKey],
      objectKey: RECORD_KEY,
    });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.record.goesBackTo).toEqual([OLD_DIGEST]);
  });

  it('writes nothing new when the switch is off, even from a clean proof', () => {
    const result = sign([reportFile(proofReport())], 0, join(root, 'switch-off'), false);
    expect(result.code).toBe(0);
    expect(payloadOf(result.text)).not.toContain('goesBackTo');
  });

  it('keeps stdout to the two lines the workflow reads as outputs', () => {
    const dir = join(root, 'stdout');
    const result = sign([reportFile(proofReport())], 0, dir);
    expect(result.out.map((l) => l.split('=')[0])).toEqual(['object-key', 'file']);
    expect(result.err).toEqual([]);
  });

  it('a record with no proof is the same bytes as before the field existed', () => {
    const dir = join(root, 'none');
    const result = sign([], undefined, dir);
    expect(result.code).toBe(0);
    expect(payloadOf(result.text)).not.toContain('goesBackTo');
    expect(payloadOf(result.text)).toBe(encodePayload(RECORD).toString('utf8'));
  });

  it.each([
    ['a red proof: the verifier refuses it', proofReport({ outcome: 'refused', ok: false }), 2],
    [
      'a warned proof: the rollback route is red',
      proofReport({ outcome: 'warned', warnings: [{ check: 'publish' }] }),
      0,
    ],
    ['a proof the verifier does not accept', proofReport(), 2],
    ['a proof the verifier could not run', proofReport(), undefined],
    [
      'a proof of another tenant image',
      proofReport({ new: { ref: `ghost-tenant:6.66.0@sha256:${'d'.repeat(64)}` } }),
      0,
    ],
    [
      'a proof whose old image is the release itself',
      proofReport({ old: { ref: `ghost-tenant:6.66.0@${TENANT_DIGEST}` } }),
      0,
    ],
    [
      'a proof with a digest that is not sha256',
      proofReport({ old: { ref: 'ghost:6.78.0-alpine' } }),
      0,
    ],
  ])('leaves the digest out for %s', (_name, report, exit) => {
    const dir = join(root, `omit-${(seq += 1)}`);
    const result = sign([reportFile(report)], exit, dir);
    expect(result.code).toBe(0);
    expect(payloadOf(result.text)).not.toContain('goesBackTo');
  });

  it('leaves the digest out when the report is missing or not JSON, and the release still signs', () => {
    const dir = join(root, 'missing');
    const missing = sign([join(root, 'no-such-report.json')], 0, dir);
    expect(missing.code).toBe(0);
    expect(missing.err[0]).toMatch(/not a readable report/);
    const garbled = sign([reportFile('{ not json')], 0, join(root, 'garbled'));
    expect(garbled.code).toBe(0);
    expect(payloadOf(garbled.text)).not.toContain('goesBackTo');
  });
});

describe('the field is part of the signed bytes and the reader checks it', () => {
  it('a tampered goesBackTo breaks the signature, so a reader refuses it', () => {
    const filled = signRecord({ ...RECORD, goesBackTo: [OLD_DIGEST] }, keys.privateKey);
    const dropped = tamperPayload(filled, (p) => p.replace(`,"goesBackTo":["${OLD_DIGEST}"]`, ''));
    const changed = tamperPayload(filled, (p) => p.replace(OLD_DIGEST, `sha256:${'e'.repeat(64)}`));
    for (const text of [dropped, changed]) {
      const read = readReleaseRecord(text, { trustedKeys: [keys.publicKey] });
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.reason).toBe('bad-signature');
    }
  });

  it('a record the old layout signed still verifies with the new reader', () => {
    const read = readReleaseRecord(signRecord(RECORD, keys.privateKey), {
      trustedKeys: [keys.publicKey],
      objectKey: RECORD_KEY,
    });
    expect(read.ok).toBe(true);
  });

  it('accepts one digest, and a list in ascending order, and refuses every other spelling', () => {
    const second = `sha256:${'f'.repeat(64)}`;
    expect(checkRecord({ ...RECORD, goesBackTo: [OLD_DIGEST, second] }).ok).toBe(true);
    const refused = [
      [],
      [second, OLD_DIGEST],
      [OLD_DIGEST, OLD_DIGEST],
      [TENANT_DIGEST],
      ['latest'],
      ['sha256:ABC'],
      'not a list',
    ];
    for (const value of refused) {
      expect(checkRecord({ ...RECORD, goesBackTo: value }).ok).toBe(false);
    }
  });

  it('still refuses a field that is neither the base nor goesBackTo', () => {
    expect(checkRecord({ ...RECORD, goesBackTo: [OLD_DIGEST], extra: 1 }).ok).toBe(false);
  });
});

describe('goesBackToFromProof, the rule alone', () => {
  it('names the old digest only for a clean verified proof of this tenant image', () => {
    expect(
      goesBackToFromProof(proofReport(), { tenantDigest: TENANT_DIGEST, verifierExit: 0 })
    ).toEqual([OLD_DIGEST]);
    expect(
      goesBackToFromProof(proofReport(), { tenantDigest: TENANT_DIGEST, verifierExit: undefined })
    ).toEqual([]);
  });
});
