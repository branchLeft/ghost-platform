// Branch edges of the quarantine helpers this PR changed: a missing
// directory, a file that is not where it should be, a record that cannot be
// parsed, and the release and sweep paths that keep bytes a refusal or a hold
// names. Each test calls the exported helper directly on a real temp directory.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const q = require('../../src/quarantine.js');

const computeDigest = (buf) => buf.toString('utf8');

let root;
let quarantinePath;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-changed-branches-'));
  quarantinePath = path.join(root, 'quarantine');
  fs.mkdirSync(quarantinePath);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function refuse(digest, record = { classification: 'csam', tier: 'two' }) {
  fs.writeFileSync(
    path.join(quarantinePath, `${digest}${q.REFUSED_SUFFIX}`),
    JSON.stringify(record)
  );
}

describe('isRefused', () => {
  it('is false when the quarantine directory does not exist', () => {
    expect(q.isRefused(path.join(root, 'missing'), 'aaa')).toBe(false);
  });

  it('is true once a refusal record exists for the digest', () => {
    expect(q.isRefused(quarantinePath, 'aaa')).toBe(false);
    refuse('aaa');
    expect(q.isRefused(quarantinePath, 'aaa')).toBe(true);
  });
});

describe('readRefusal', () => {
  it('is null for a digest that was never refused', () => {
    expect(q.readRefusal(quarantinePath, 'aaa')).toBeNull();
  });

  it('reads back an unparseable record as a tier-two refusal', () => {
    fs.writeFileSync(path.join(quarantinePath, `bbb${q.REFUSED_SUFFIX}`), '{not json');
    expect(q.readRefusal(quarantinePath, 'bbb')).toEqual({
      classification: 'csam',
      tier: 'two',
      evidence: 'bbb',
    });
  });

  it('reads a JSON value that is not an object as a tier-two refusal', () => {
    fs.writeFileSync(path.join(quarantinePath, `ccc${q.REFUSED_SUFFIX}`), '[1, 2]');
    expect(q.readRefusal(quarantinePath, 'ccc')).toEqual({
      classification: 'csam',
      tier: 'two',
      evidence: 'ccc',
    });
  });

  it('keeps the tier a valid record says', () => {
    refuse('ddd', { classification: 'csam', tier: 'one' });
    expect(q.readRefusal(quarantinePath, 'ddd')).toMatchObject({ tier: 'one', evidence: 'ddd' });
  });
});

describe('quarantinedBytesMatch', () => {
  it('is false when no bytes are quarantined under the digest', async () => {
    expect(await q.quarantinedBytesMatch(quarantinePath, 'aaa', computeDigest)).toBe(false);
  });

  it('is false when the bytes do not hash to the digest', async () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'zzz');
    expect(await q.quarantinedBytesMatch(quarantinePath, 'aaa', computeDigest)).toBe(false);
  });

  it('is true when the bytes hash to the digest', async () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    expect(await q.quarantinedBytesMatch(quarantinePath, 'aaa', computeDigest)).toBe(true);
  });

  it('throws for a read error other than a missing file', async () => {
    fs.mkdirSync(path.join(quarantinePath, 'aaa'));
    await expect(q.quarantinedBytesMatch(quarantinePath, 'aaa', computeDigest)).rejects.toThrow();
  });
});

describe('releaseBytes', () => {
  it('is false and removes nothing when the digest has no bytes here', () => {
    expect(q.releaseBytes(quarantinePath, 'aaa')).toBe(false);
  });

  it('removes unrefused bytes and reports that it did', () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    expect(q.releaseBytes(quarantinePath, 'aaa')).toBe(true);
    expect(fs.existsSync(path.join(quarantinePath, 'aaa'))).toBe(false);
  });

  it('puts refused bytes back and keeps them', () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    refuse('aaa');
    expect(q.releaseBytes(quarantinePath, 'aaa')).toBe(false);
    expect(fs.readFileSync(path.join(quarantinePath, 'aaa'), 'utf8')).toBe('aaa');
  });

  it('keeps bytes that only a hold sidecar names when keepIfHeld is set', () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    fs.writeFileSync(path.join(quarantinePath, `aaa${q.HOLDS_SUFFIX}`), '{}');
    expect(q.releaseBytes(quarantinePath, 'aaa', { keepIfHeld: true })).toBe(false);
    expect(fs.existsSync(path.join(quarantinePath, 'aaa'))).toBe(true);
  });

  it('releases bytes with a hold sidecar when keepIfHeld is not set', () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    fs.writeFileSync(path.join(quarantinePath, `aaa${q.HOLDS_SUFFIX}`), '{}');
    expect(q.releaseBytes(quarantinePath, 'aaa')).toBe(true);
  });

  it('calls the onMovedAside seam once the bytes are moved aside', () => {
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    const onMovedAside = vi.fn();
    expect(q.releaseBytes(quarantinePath, 'aaa', { onMovedAside })).toBe(true);
    expect(onMovedAside).toHaveBeenCalledTimes(1);
  });
});

describe('sweepReleasing', () => {
  it('does nothing when the quarantine directory does not exist', () => {
    const logger = { error: vi.fn() };
    expect(() => q.sweepReleasing(path.join(root, 'missing'), computeDigest, logger)).not.toThrow();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('deletes an aside copy whose digest is neither refused nor held', () => {
    const aside = `aaa${q.RELEASING_INFIX}1.x`;
    fs.writeFileSync(path.join(quarantinePath, aside), 'aaa');
    q.sweepReleasing(quarantinePath, computeDigest, { error: vi.fn() });
    expect(fs.existsSync(path.join(quarantinePath, aside))).toBe(false);
  });

  it('deletes an aside copy of a refused digest whose target already matches', () => {
    refuse('aaa');
    fs.writeFileSync(path.join(quarantinePath, 'aaa'), 'aaa');
    const aside = `aaa${q.RELEASING_INFIX}2.x`;
    fs.writeFileSync(path.join(quarantinePath, aside), 'aaa');
    q.sweepReleasing(quarantinePath, computeDigest, { error: vi.fn() });
    expect(fs.existsSync(path.join(quarantinePath, aside))).toBe(false);
  });

  it('restores the aside copy to its digest when the target is missing', () => {
    refuse('bbb');
    const aside = `bbb${q.RELEASING_INFIX}3.x`;
    fs.writeFileSync(path.join(quarantinePath, aside), 'bbb');
    q.sweepReleasing(quarantinePath, computeDigest, { error: vi.fn() });
    expect(fs.readFileSync(path.join(quarantinePath, 'bbb'), 'utf8')).toBe('bbb');
    expect(fs.existsSync(path.join(quarantinePath, aside))).toBe(false);
  });

  it('restores the aside copy when the target does not hash to the digest', () => {
    refuse('ccc');
    fs.writeFileSync(path.join(quarantinePath, 'ccc'), 'other');
    const aside = `ccc${q.RELEASING_INFIX}4.x`;
    fs.writeFileSync(path.join(quarantinePath, aside), 'ccc');
    q.sweepReleasing(quarantinePath, computeDigest, { error: vi.fn() });
    expect(fs.readFileSync(path.join(quarantinePath, 'ccc'), 'utf8')).toBe('ccc');
  });

  it('leaves names without the release infix alone', () => {
    fs.writeFileSync(path.join(quarantinePath, 'ddd'), 'ddd');
    q.sweepReleasing(quarantinePath, computeDigest, { error: vi.fn() });
    expect(fs.existsSync(path.join(quarantinePath, 'ddd'))).toBe(true);
  });
});

describe('refusedRecordsOf', () => {
  it('lists each refusal record with its parsed verdict', () => {
    refuse('eee', { classification: 'csam', tier: 'two' });
    expect(q.refusedRecordsOf(quarantinePath)).toEqual([
      { digest: 'eee', record: expect.objectContaining({ tier: 'two', evidence: 'eee' }) },
    ]);
  });
});
