import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  quarantineBytes,
  quarantinedBytesMatch,
  writeFileAtomicSync,
  isRefused,
  readRefusal,
  sealRefusal,
  listSealedItems,
  releaseBytes,
  sweepReleasing,
  sweepOrphans,
} = require('../../src/quarantine.js');
const { digestBytes } = require('../../src/pdq.js');

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quarantine-test-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('quarantineBytes', () => {
  it('creates the quarantine directory if it does not exist yet', async () => {
    const quarantinePath = path.join(tmpDir, 'nested', 'quarantine');
    await quarantineBytes(quarantinePath, 'digest-1', Buffer.from('bytes'));
    const written = await fs.readFile(path.join(quarantinePath, 'digest-1'));
    expect(written.toString()).toBe('bytes');
  });

  it('names the file by digest, not by any uploader-chosen name', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    const target = await quarantineBytes(quarantinePath, 'abc123', Buffer.from('x'));
    expect(path.basename(target)).toBe('abc123');
  });

  it('writing the same digest twice is a no-op in effect', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await quarantineBytes(quarantinePath, 'abc123', Buffer.from('same-bytes'));
    await quarantineBytes(quarantinePath, 'abc123', Buffer.from('same-bytes'));
    const written = await fs.readFile(path.join(quarantinePath, 'abc123'));
    expect(written.toString()).toBe('same-bytes');
  });
});

describe('atomic writes', () => {
  // A hard link keeps pointing at whichever inode it was made against. An
  // in-place rewrite changes that inode, so the link sees the new bytes (or
  // a prefix of them, mid-write); a temp-file-and-rename swaps the directory
  // entry and leaves the old inode whole. This is the observable difference
  // between the two, deterministic rather than timing-dependent.
  it('replaces a quarantined file by rename, never by rewriting it in place', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await quarantineBytes(quarantinePath, 'abc123', Buffer.from('old-bytes'));
    const reader = path.join(tmpDir, 'reader-view');
    await fs.link(path.join(quarantinePath, 'abc123'), reader);

    await quarantineBytes(quarantinePath, 'abc123', Buffer.from('new-bytes-longer'));

    expect((await fs.readFile(reader)).toString()).toBe('old-bytes');
    expect((await fs.readFile(path.join(quarantinePath, 'abc123'))).toString()).toBe(
      'new-bytes-longer'
    );
  });

  it('leaves no temp file behind', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await quarantineBytes(quarantinePath, 'abc123', Buffer.from('bytes'));
    expect(await fs.readdir(quarantinePath)).toEqual(['abc123']);
  });

  it('removes its temp file when the rename fails', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    // A directory where the file should go makes the rename fail.
    await fs.mkdir(path.join(quarantinePath, 'abc123'), { recursive: true });
    await expect(quarantineBytes(quarantinePath, 'abc123', Buffer.from('x'))).rejects.toThrow();
    expect(await fs.readdir(quarantinePath)).toEqual(['abc123']);
  });

  it('the synchronous form also replaces by rename and cleans up on failure', async () => {
    const dir = path.join(tmpDir, 'sync');
    await fs.mkdir(dir);
    const target = path.join(dir, 'file.json');
    writeFileAtomicSync(target, 'old');
    await fs.link(target, path.join(tmpDir, 'sync-reader'));
    writeFileAtomicSync(target, 'new');
    expect((await fs.readFile(path.join(tmpDir, 'sync-reader'))).toString()).toBe('old');
    expect((await fs.readFile(target)).toString()).toBe('new');

    await fs.mkdir(path.join(dir, 'blocked'));
    expect(() => writeFileAtomicSync(path.join(dir, 'blocked'), 'x')).toThrow();
    expect((await fs.readdir(dir)).sort()).toEqual(['blocked', 'file.json']);
  });
});

describe('quarantinedBytesMatch', () => {
  it('is true only for bytes that hash to the name they are filed under', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    const bytes = Buffer.from('whole-upload');
    const digest = digestBytes(bytes);
    expect(await quarantinedBytesMatch(quarantinePath, digest, digestBytes)).toBe(false);

    await quarantineBytes(quarantinePath, digest, bytes);
    expect(await quarantinedBytesMatch(quarantinePath, digest, digestBytes)).toBe(true);

    await fs.truncate(path.join(quarantinePath, digest), 4);
    expect(await quarantinedBytesMatch(quarantinePath, digest, digestBytes)).toBe(false);
  });

  it('rethrows a read failure that is not a missing file', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(path.join(quarantinePath, 'a-directory'), { recursive: true });
    await expect(
      quarantinedBytesMatch(quarantinePath, 'a-directory', digestBytes)
    ).rejects.toThrow();
  });
});

describe('sealRefusal', () => {
  const bytes = Buffer.from('refused-bytes');
  const digest = digestBytes(bytes);
  const verdict = { classification: 'csam', matchType: 'exact', source: 'test' };

  it('writes a record naming the refusal, and the bytes', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    expect(isRefused(quarantinePath, digest)).toBe(false);
    expect(readRefusal(quarantinePath, digest)).toBeNull();

    await sealRefusal(quarantinePath, digest, bytes, verdict, digestBytes, {
      now: () => '2026-11-20T10:00:00.000Z',
    });

    expect(await fs.readFile(path.join(quarantinePath, digest))).toEqual(bytes);
    expect(isRefused(quarantinePath, digest)).toBe(true);
    expect(readRefusal(quarantinePath, digest)).toEqual({
      classification: 'csam',
      matchType: 'exact',
      source: 'test',
      tier: 'two',
      action: 'seal',
      sealedAt: '2026-11-20T10:00:00.000Z',
      item: 1,
      evidence: digest,
    });
  });

  it('repairs quarantined bytes that do not match their digest', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await quarantineBytes(quarantinePath, digest, bytes.subarray(0, 3));
    await sealRefusal(quarantinePath, digest, bytes, verdict, digestBytes);
    expect(await fs.readFile(path.join(quarantinePath, digest))).toEqual(bytes);
  });

  it('never rewrites matching bytes or an existing record', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await sealRefusal(quarantinePath, digest, bytes, verdict, digestBytes);
    const reader = path.join(tmpDir, 'reader');
    await fs.link(path.join(quarantinePath, digest), reader);

    await sealRefusal(
      quarantinePath,
      digest,
      bytes,
      { classification: 'harmful-abusive-material' },
      digestBytes
    );

    expect(readRefusal(quarantinePath, digest).classification).toBe('csam');
    // Same inode: the bytes were left alone, not rewritten.
    const [a, b] = await Promise.all([fs.stat(reader), fs.stat(path.join(quarantinePath, digest))]);
    expect(a.ino).toBe(b.ino);
  });

  it('reads an unparseable record as a refusal worded generically', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), '{not json');
    // Unreadable is the tier nothing lifts.
    expect(readRefusal(quarantinePath, digest)).toEqual({
      classification: 'csam',
      tier: 'two',
      evidence: digest,
    });
  });

  it('rethrows a record read failure that is not a missing file', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(path.join(quarantinePath, `${digest}.refused.json`), { recursive: true });
    expect(() => readRefusal(quarantinePath, digest)).toThrow();
  });
});

describe('isRefused', () => {
  it('fails closed: a record it cannot stat is an error, never "not refused"', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(quarantinePath);
    const record = path.join(quarantinePath, 'abc.refused.json');
    // A link to itself: existsSync would call this "absent"; stat says ELOOP.
    await fs.symlink(record, record);
    expect(() => isRefused(quarantinePath, 'abc')).toThrow(/ELOOP/);
  });

  it('is false only when the record is missing', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(quarantinePath);
    expect(isRefused(quarantinePath, 'abc')).toBe(false);
  });
});

describe('releaseBytes', () => {
  const bytes = Buffer.from('held-bytes');
  const digest = digestBytes(bytes);
  let quarantinePath;
  const listing = () => fs.readdir(quarantinePath);

  beforeEach(async () => {
    quarantinePath = path.join(tmpDir, 'quarantine');
    await quarantineBytes(quarantinePath, digest, bytes);
  });

  it('removes unrefused bytes and leaves no aside copy', async () => {
    expect(releaseBytes(quarantinePath, digest)).toBe(true);
    expect(await listing()).toEqual([]);
  });

  it('is a no-op for bytes already gone', async () => {
    await fs.rm(path.join(quarantinePath, digest));
    expect(releaseBytes(quarantinePath, digest)).toBe(false);
  });

  it('puts the bytes back when a record lands after they were moved aside', async () => {
    const released = releaseBytes(quarantinePath, digest, {
      onMovedAside: () => {
        writeFileAtomicSync(path.join(quarantinePath, `${digest}.refused.json`), '{}');
      },
    });
    expect(released).toBe(false);
    expect((await listing()).sort()).toEqual([digest, `${digest}.refused.json`].sort());
  });

  it('puts the bytes back and rethrows when the record cannot be checked', async () => {
    const record = path.join(quarantinePath, `${digest}.refused.json`);
    expect(() =>
      releaseBytes(quarantinePath, digest, {
        onMovedAside: () => fsSync.symlinkSync(record, record),
      })
    ).toThrow(/ELOOP/);
    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
  });

  it('throws, leaving the aside copy for the sweep, when putting the bytes back fails', async () => {
    expect(() =>
      releaseBytes(quarantinePath, digest, {
        onMovedAside: () => {
          writeFileAtomicSync(path.join(quarantinePath, `${digest}.refused.json`), '{}');
          fsSync.mkdirSync(path.join(quarantinePath, digest, 'in-the-way'), { recursive: true });
        },
      })
    ).toThrow();
    expect((await listing()).some((n) => n.startsWith(`${digest}.releasing.`))).toBe(true);
  });

  it('rethrows a move-aside failure that is not a missing file', async () => {
    const notADirectory = path.join(tmpDir, 'plain-file');
    await fs.writeFile(notADirectory, '');
    expect(() => releaseBytes(notADirectory, digest)).toThrow(/ENOTDIR/);
  });
});

describe('sweepReleasing', () => {
  const bytes = Buffer.from('left-aside');
  const digest = digestBytes(bytes);
  const logger = {
    lines: [],
    error(...args) {
      this.lines.push(args.map(String).join(' '));
    },
  };
  let quarantinePath;

  beforeEach(async () => {
    quarantinePath = path.join(tmpDir, 'quarantine');
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(path.join(quarantinePath, `${digest}.releasing.1.abc`), bytes);
    logger.lines = [];
  });

  it('deletes an aside copy of an unrefused digest', async () => {
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect(await fs.readdir(quarantinePath)).toEqual([]);
  });

  it('restores an aside copy of a refused digest whose bytes are missing', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), '{}');
    sweepReleasing(quarantinePath, digestBytes, logger);
    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
    expect((await fs.readdir(quarantinePath)).sort()).toEqual(
      [digest, `${digest}.refused.json`].sort()
    );
  });

  it('drops an aside copy of a refused digest whose bytes are already in place', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), '{}');
    await fs.writeFile(path.join(quarantinePath, digest), bytes);
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect((await fs.readdir(quarantinePath)).sort()).toEqual(
      [digest, `${digest}.refused.json`].sort()
    );
  });

  it('replaces mismatched bytes of a refused digest with the aside copy', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), '{}');
    await fs.writeFile(path.join(quarantinePath, digest), 'trunc');
    sweepReleasing(quarantinePath, digestBytes, logger);
    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
  });

  it('leaves an aside copy it cannot check, and logs it', async () => {
    const record = path.join(quarantinePath, `${digest}.refused.json`);
    await fs.symlink(record, record);
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect(await fs.readdir(quarantinePath)).toContain(`${digest}.releasing.1.abc`);
    expect(logger.lines.some((l) => l.includes('could not sweep'))).toBe(true);
  });

  it('restores an aside copy of a held digest whose bytes are missing', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.holds.json`), '{"owners":{}}');
    sweepReleasing(quarantinePath, digestBytes, logger);
    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
    expect((await fs.readdir(quarantinePath)).sort()).toEqual(
      [digest, `${digest}.holds.json`].sort()
    );
  });

  it('drops an aside copy of a held digest whose bytes are already in place', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.holds.json`), '{"owners":{}}');
    await fs.writeFile(path.join(quarantinePath, digest), bytes);
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect((await fs.readdir(quarantinePath)).sort()).toEqual(
      [digest, `${digest}.holds.json`].sort()
    );
  });

  it('counts a sidecar nobody can parse as a hold', async () => {
    await fs.writeFile(path.join(quarantinePath, `${digest}.holds.json`), 'not json');
    sweepReleasing(quarantinePath, digestBytes, logger);
    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
  });

  it('leaves the aside copy, and logs it, when the sidecar cannot be checked', async () => {
    const sidecar = path.join(quarantinePath, `${digest}.holds.json`);
    await fs.symlink(sidecar, sidecar);
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect(await fs.readdir(quarantinePath)).toContain(`${digest}.releasing.1.abc`);
    expect(logger.lines.some((l) => l.includes('could not sweep'))).toBe(true);
  });

  it('does not touch another digest’s sidecar when deleting an unheld aside copy', async () => {
    const other = digestBytes(Buffer.from('another'));
    await fs.writeFile(path.join(quarantinePath, `${other}.holds.json`), '{"owners":{}}');
    sweepReleasing(quarantinePath, digestBytes, logger);
    expect(await fs.readdir(quarantinePath)).toEqual([`${other}.holds.json`]);
  });

  it('does nothing when there is no quarantine directory', () => {
    expect(() => sweepReleasing(path.join(tmpDir, 'absent'), digestBytes, logger)).not.toThrow();
  });
});

describe('sealRefusal restoring an aside copy', () => {
  it('moves a releaser’s aside copy back rather than rewriting', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    const bytes = Buffer.from('aside-bytes');
    const digest = digestBytes(bytes);
    await fs.mkdir(quarantinePath);
    const aside = path.join(quarantinePath, `${digest}.releasing.9.def`);
    await fs.writeFile(aside, bytes);
    const reader = path.join(tmpDir, 'reader');
    await fs.link(aside, reader);

    await sealRefusal(quarantinePath, digest, bytes, { classification: 'csam' }, digestBytes);

    const [a, b] = await Promise.all([fs.stat(reader), fs.stat(path.join(quarantinePath, digest))]);
    expect(a.ino).toBe(b.ino);
  });

  it('falls back to the buffer when every aside copy is wrong', async () => {
    const quarantinePath = path.join(tmpDir, 'quarantine');
    const bytes = Buffer.from('real-bytes');
    const digest = digestBytes(bytes);
    await fs.mkdir(quarantinePath);
    await fs.writeFile(path.join(quarantinePath, `${digest}.releasing.9.def`), 'wrong');

    await sealRefusal(quarantinePath, digest, bytes, { classification: 'csam' }, digestBytes);

    await expect(fs.readFile(path.join(quarantinePath, digest))).resolves.toEqual(bytes);
  });
});

describe('listSealedItems', () => {
  const verdict = { classification: 'csam', matchType: 'exact', source: 'test' };
  const freeze = { classification: 'harmful-abusive-material', source: 'test' };
  const digestOf = (text) => digestBytes(Buffer.from(text));
  const FIRST_AT = '2026-11-20T10:00:00.000Z';
  const SECOND_AT = '2026-11-21T10:00:00.000Z';
  let quarantinePath;

  beforeEach(() => {
    quarantinePath = path.join(tmpDir, 'quarantine');
  });

  // Seals the bytes of `text` under their own digest, at `at` and with `item`
  // when given.
  const seal = (text, sealVerdict = verdict, at = undefined, item = undefined) =>
    sealRefusal(quarantinePath, digestOf(text), Buffer.from(text), sealVerdict, digestBytes, {
      now: () => at ?? new Date().toISOString(),
      item,
    });

  // The claim files in the directory, sorted by name.
  const claimFiles = async () =>
    (await fs.readdir(quarantinePath)).filter((n) => n.endsWith('.claim')).sort();

  it('numbers two seals 1 and 2, claims both, and lists both sorted', async () => {
    await seal('first', verdict, FIRST_AT);
    await seal('second', verdict, SECOND_AT);

    expect(readRefusal(quarantinePath, digestOf('first')).item).toBe(1);
    expect(readRefusal(quarantinePath, digestOf('second')).item).toBe(2);
    expect(await claimFiles()).toEqual(['sealed-item-1.claim', 'sealed-item-2.claim']);
    expect(listSealedItems(quarantinePath)).toEqual({
      items: [
        { item: 1, sealedAt: FIRST_AT },
        { item: 2, sealedAt: SECOND_AT },
      ],
      skipped: 0,
    });
  });

  it('takes the number after a claim file made by hand before the seal', async () => {
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(path.join(quarantinePath, 'sealed-item-1.claim'), '');

    await seal('first');
    expect(readRefusal(quarantinePath, digestOf('first')).item).toBe(2);
  });

  it('a claim taken by another process in between gives the next number', async () => {
    const real = fsSync.writeFileSync;
    let raced = false;
    const spy = vi.spyOn(fsSync, 'writeFileSync').mockImplementation((file, ...rest) => {
      if (!raced && String(file).endsWith('sealed-item-1.claim')) {
        raced = true;
        // The other process takes number 1 first, with the same arguments.
        real(file, ...rest);
      }
      // The adapter's own call now fails with EEXIST.
      return real(file, ...rest);
    });
    try {
      await seal('first');
    } finally {
      spy.mockRestore();
    }

    expect(readRefusal(quarantinePath, digestOf('first')).item).toBe(2);
    expect(await claimFiles()).toEqual(['sealed-item-1.claim', 'sealed-item-2.claim']);
  });

  it('after every claim file is deleted, takes one more than the highest item', async () => {
    await seal('first');
    await seal('second');
    for (const name of await claimFiles()) {
      await fs.rm(path.join(quarantinePath, name));
    }

    await seal('third');
    expect(readRefusal(quarantinePath, digestOf('third')).item).toBe(3);
  });

  it('a second call over the same directory lists the same numbers and seals on', async () => {
    await seal('first', verdict, FIRST_AT);
    await seal('second', verdict, SECOND_AT);

    expect(listSealedItems(quarantinePath)).toEqual({
      items: [
        { item: 1, sealedAt: FIRST_AT },
        { item: 2, sealedAt: SECOND_AT },
      ],
      skipped: 0,
    });
    await seal('third');
    expect(readRefusal(quarantinePath, digestOf('third')).item).toBe(3);
  });

  it('a seal given an item carries it and takes no claim', async () => {
    await seal('first');
    const second = digestOf('second');
    await sealRefusal(quarantinePath, second, Buffer.from('second'), verdict, digestBytes, {
      item: 1,
    });

    expect(readRefusal(quarantinePath, second).item).toBe(1);
    expect(await claimFiles()).toEqual(['sealed-item-1.claim']);
  });

  it('lists one entry per item, with the earliest sealedAt of its records', async () => {
    await seal('a', verdict, SECOND_AT, 1);
    await seal('b', verdict, FIRST_AT, 1);
    await seal('c', verdict, '2026-11-22T10:00:00.000Z', 1);

    expect(listSealedItems(quarantinePath)).toEqual({
      items: [{ item: 1, sealedAt: FIRST_AT }],
      skipped: 0,
    });
  });

  it('still seals when no number can be claimed; the next list numbers it', async () => {
    const real = fsSync.writeFileSync;
    const spy = vi.spyOn(fsSync, 'writeFileSync').mockImplementation((file, ...rest) => {
      if (String(file).endsWith('sealed-item-1.claim')) {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return real(file, ...rest);
    });
    try {
      await seal('first', verdict, FIRST_AT);
    } finally {
      spy.mockRestore();
    }

    expect(readRefusal(quarantinePath, digestOf('first')).item).toBeUndefined();
    expect(await fs.readFile(path.join(quarantinePath, digestOf('first')))).toEqual(
      Buffer.from('first')
    );
    expect(listSealedItems(quarantinePath)).toEqual({
      items: [{ item: 1, sealedAt: FIRST_AT }],
      skipped: 0,
    });
  });

  it('a tier-one freeze gets no item, takes no claim, and is not listed', async () => {
    await seal('frozen', freeze);

    expect(readRefusal(quarantinePath, digestOf('frozen')).item).toBeUndefined();
    expect(await claimFiles()).toEqual([]);
    expect(listSealedItems(quarantinePath)).toEqual({ items: [], skipped: 0 });
  });

  it('gives a legacy record a number on the first list and keeps it on the second', async () => {
    const digest = digestOf('legacy');
    await fs.mkdir(quarantinePath, { recursive: true });
    const legacy = {
      classification: 'csam',
      matchType: 'exact',
      source: 'test',
      tier: 'two',
      action: 'seal',
      sealedAt: FIRST_AT,
    };
    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), JSON.stringify(legacy));

    const expected = { items: [{ item: 1, sealedAt: FIRST_AT }], skipped: 0 };
    expect(listSealedItems(quarantinePath)).toEqual(expected);
    expect(listSealedItems(quarantinePath)).toEqual(expected);
    expect(readRefusal(quarantinePath, digest).item).toBe(1);
  });

  it('skips and counts an unparseable record, and still lists the others', async () => {
    await seal('first', verdict, FIRST_AT);
    const broken = path.join(quarantinePath, `${digestOf('broken')}.refused.json`);
    await fs.writeFile(broken, '{not json');

    expect(listSealedItems(quarantinePath)).toEqual({
      items: [{ item: 1, sealedAt: FIRST_AT }],
      skipped: 1,
    });
  });

  it('sealing the same digest twice keeps its number and takes no second claim', async () => {
    await seal('first');
    await seal('second');
    await seal('first');

    expect(readRefusal(quarantinePath, digestOf('first')).item).toBe(1);
    expect(listSealedItems(quarantinePath).items.map((i) => i.item)).toEqual([1, 2]);
    expect(await claimFiles()).toEqual(['sealed-item-1.claim', 'sealed-item-2.claim']);
  });

  it('the orphan sweep leaves claim files alone', async () => {
    await seal('first');
    const logger = { error() {} };
    sweepOrphans(quarantinePath, { minAgeMs: 0, now: () => Date.now() + 120_000, logger });
    expect(await claimFiles()).toEqual(['sealed-item-1.claim']);
  });
});
