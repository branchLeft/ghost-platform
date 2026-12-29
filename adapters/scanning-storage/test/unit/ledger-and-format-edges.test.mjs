// Edges of the copy ledger and of the container reads: what an older release,
// a removed file or a damaged header can leave behind.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pngBytes } from '../helpers/real-images.mjs';

const require = createRequire(import.meta.url);
const q = require('../../src/quarantine.js');
const { pdqHashOfImage, REASON } = require('../../src/pdq.js');

const OWNER = 'owner';
const ROOT = 'content/images';
const PATH = '2026/12/photo.png';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ledger-format-edges-test-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const ledgerFile = () =>
  path.join(
    dir,
    fsSync.readdirSync(dir).find((n) => n.endsWith(q.COPIES_SUFFIX))
  );

describe('asking about a copy', () => {
  it('is marked only for this owner, a known path and an unfrozen family', () => {
    expect(q.markCopyAsked(dir, OWNER, ROOT, PATH, 'now')).toBe(false);
    q.recordCopy(dir, OWNER, ROOT, PATH, 'd1');
    expect(q.markCopyAsked(dir, 'another', ROOT, PATH, 'now')).toBe(false);
    expect(q.markCopyAsked(dir, OWNER, ROOT, `size/w600/${PATH}`, 'now')).toBe(false);
    expect(q.markCopyAsked(dir, OWNER, ROOT, PATH, 'now')).toBe(true);
    q.freezeFamily(ledgerFile(), { tier: 'one' });
    expect(q.markCopyAsked(dir, OWNER, ROOT, PATH, 'later')).toBe(false);
  });

  it('lists a copy from an older release as never asked, and no withheld copy', () => {
    q.writeLedger(path.join(dir, `a${q.COPIES_SUFFIX}`), {
      owner: OWNER,
      family: PATH,
      copies: [
        { path: PATH, digest: 'd1' },
        { path: `size/w600/${PATH}`, digest: 'd2', withheld: true },
      ],
    });
    expect(q.listCopiesToRecheck(dir, OWNER)).toEqual([
      { path: PATH, digest: 'd1', askedAt: null },
    ]);
  });
});

describe('the pictures kept with a copy', () => {
  it('need an entry, and are named once', () => {
    expect(() => q.keepWithCopy(dir, OWNER, ROOT, PATH, 'k')).toThrow('no ledger entry');
    q.recordCopy(dir, OWNER, ROOT, PATH, 'd1');
    q.keepWithCopy(dir, OWNER, ROOT, PATH, 'd1');
    q.keepWithCopy(dir, OWNER, ROOT, PATH, 'k');
    q.keepWithCopy(dir, OWNER, ROOT, PATH, 'k');
    expect(q.entryOf(dir, OWNER, ROOT, PATH).kept).toEqual(['k']);
  });
});

const box = (size, type, extra = Buffer.alloc(0)) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, extra]);
};

describe('a file whose container cannot be walked', () => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const brand = Buffer.from('mif1\0\0\0\0mif1', 'latin1');
  const ftyp = box(20, 'ftyp', brand);

  it.each([
    ['a PNG chunk running past the end', Buffer.concat([sig, box(9999, 'tEXt'), Buffer.alloc(8)])],
    ['a PNG with no image data', Buffer.concat([sig, box(0, 'tEXt'), Buffer.alloc(4)])],
    ['a box with a cut long size', Buffer.concat([ftyp, box(1, 'free')])],
    ['a box of size zero', Buffer.concat([ftyp, box(0, 'mdat')])],
    ['a box running past the end', Buffer.concat([ftyp, box(500, 'free')])],
    ['a brand box with no size', Buffer.concat([box(0, 'ftyp', brand)])],
  ])('gives %s no hash', async (_name, bytes) => {
    const result = await pdqHashOfImage(bytes);
    expect(result.hashes).toEqual([]);
    expect(result.reason).toBe(REASON.UNREADABLE);
  });

  it('hashes an ordinary picture under no limits of its own', async () => {
    expect((await pdqHashOfImage(pngBytes('plain'), {})).hashes.length).toBeGreaterThan(0);
    expect((await pdqHashOfImage(Buffer.alloc(0))).reason).toBe(REASON.EMPTY);
  });
});
