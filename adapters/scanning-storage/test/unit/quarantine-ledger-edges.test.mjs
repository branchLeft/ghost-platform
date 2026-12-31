// The family ledger's edges: a ledger that is gone, a match that overrides a
// lift which stopped part way, and copies whose entries were opened meanwhile.
// Each one is what a restart or a racing writer can leave on disk.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const quarantine = require('../../src/quarantine.js');

const { freezeFamily, markCopiesWithheld, unfreezeFamily, markFamilyLifting, markCopiesServed } =
  quarantine;
const MATCH = { tier: 'two', classification: 'known', matchType: 'exact', item: 1 };

let tmpDir;
let file;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quarantine-ledger-edges-test-'));
  file = path.join(tmpDir, 'family.copies.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const writeLedgerFile = (ledger) => fsSync.writeFileSync(file, JSON.stringify(ledger));
const readLedgerFile = () => JSON.parse(fsSync.readFileSync(file, 'utf8'));
const copy = (over = {}) => ({
  path: 'a/one.png',
  digest: 'd1',
  askedAt: '2026-12-01T00:00:00.000Z',
  opened: null,
  ...over,
});

describe('a family whose ledger is gone', () => {
  it('freezes nothing, withholds nothing, and unfreezes nothing', () => {
    expect(freezeFamily(file, MATCH)).toBeNull();
    expect(markCopiesWithheld(file, [copy()])).toEqual([]);
    expect(markFamilyLifting(file, true)).toBeNull();
    expect(() => unfreezeFamily(file, ['a/one.png'])).not.toThrow();
    expect(() => markCopiesServed(file, ['a/one.png'])).not.toThrow();
    expect(fsSync.existsSync(file)).toBe(false);
  });
});

describe('a match over a lift that stopped part way', () => {
  it('clears the lifting mark, opens every entry, and reports that the lift ended', () => {
    writeLedgerFile({ copies: [copy({ withheld: true })], lifting: true });

    const result = freezeFamily(file, MATCH);

    expect(result.liftEnded).toBe(true);
    expect(result.frozen.tier).toBe('two');
    const onDisk = readLedgerFile();
    expect(onDisk.lifting).toBeUndefined();
    expect(onDisk.frozen.tier).toBe('two');
    expect(onDisk.copies[0].withheld).toBeUndefined();
    expect(typeof onDisk.copies[0].opened).toBe('string');
  });

  it('a plain freeze with no lift to end reports liftEnded false', () => {
    writeLedgerFile({ copies: [copy()] });

    expect(freezeFamily(file, MATCH).liftEnded).toBe(false);
  });
});

describe('copies that were opened while a takedown was under way', () => {
  it('marks withheld only the entries still as they were dealt with, and returns the rest', () => {
    const still = copy({ path: 'a/still.png', opened: null });
    const reopened = copy({ path: 'a/reopened.png', opened: 'old' });
    const gone = copy({ path: 'a/gone.png' });
    writeLedgerFile({
      copies: [{ ...still }, { ...reopened, opened: 'new' }],
    });

    const back = markCopiesWithheld(file, [still, reopened, gone]);

    expect(back).toEqual([reopened, gone]);
    const onDisk = readLedgerFile();
    expect(onDisk.copies.find((c) => c.path === 'a/still.png').withheld).toBe(true);
    expect(onDisk.copies.find((c) => c.path === 'a/reopened.png').withheld).toBeUndefined();
  });

  it('serves the named copies again and takes their freeze off on unfreeze', () => {
    writeLedgerFile({
      copies: [copy({ path: 'a/one.png', withheld: true, kept: ['x'] }), copy({ path: 'b.png' })],
      frozen: MATCH,
      lifting: true,
    });

    markCopiesServed(file, ['a/one.png']);
    unfreezeFamily(file, ['a/one.png']);

    const onDisk = readLedgerFile();
    expect(onDisk.frozen).toBeUndefined();
    expect(onDisk.lifting).toBeUndefined();
    expect(onDisk.copies[0].withheld).toBeUndefined();
    expect(onDisk.copies[0].kept).toBeUndefined();
  });

  it('clears the lifting mark when asked to, and sets it when asked', () => {
    writeLedgerFile({ copies: [copy()] });

    expect(markFamilyLifting(file, true).lifting).toBe(true);
    expect(markFamilyLifting(file, false).lifting).toBeUndefined();
    expect(readLedgerFile().lifting).toBeUndefined();
  });
});

describe('reading a family’s freeze state back', () => {
  const { stillFrozen, isLifting, freezeStateOf, COPIES_SUFFIX, familyKeyOf } = quarantine;

  it('says a family is still frozen only while its ledger says so and it is not being lifted', () => {
    expect(stillFrozen(file)).toBe(false);

    writeLedgerFile({ copies: [copy()], frozen: MATCH });
    expect(stillFrozen(file)).toBe(true);
    expect(isLifting(file)).toBe(false);

    writeLedgerFile({ copies: [copy()], frozen: MATCH, lifting: true });
    expect(stillFrozen(file)).toBe(false);
    expect(isLifting(file)).toBe(true);
  });

  it('treats a ledger that cannot be read as neither frozen nor lifting', () => {
    fsSync.writeFileSync(file, '{not json');

    expect(stillFrozen(file)).toBe(false);
    expect(isLifting(file)).toBe(false);
  });

  it('reads the freeze state of the family a stored path belongs to, and none when there is no ledger', () => {
    const owner = 'LocalImagesStorage:/var/lib/ghost/content/images';
    const storageRoot = 'content/images';
    const storedPath = '2026/12/photo.png';
    const familyKey = familyKeyOf(storedPath, storageRoot);
    const id = require('node:crypto')
      .createHash('sha256')
      .update(`${owner}\0${familyKey}`)
      .digest('hex');
    const ledgerFile = path.join(tmpDir, `${id}${COPIES_SUFFIX}`);

    expect(freezeStateOf(tmpDir, owner, storageRoot, storedPath)).toBeNull();

    fsSync.writeFileSync(
      ledgerFile,
      JSON.stringify({ copies: [copy({ path: storedPath })], frozen: MATCH, lifting: true })
    );
    expect(freezeStateOf(tmpDir, owner, storageRoot, storedPath)).toEqual({
      frozen: true,
      lifting: true,
    });
  });
});

describe('the family a stored path belongs to', () => {
  const { familyKeyOf } = quarantine;

  it('drops the storage root and the original mark, so a resized copy shares its family', () => {
    expect(familyKeyOf('content/images/2026/12/photo_o.png', 'content/images')).toBe(
      familyKeyOf('content/images/2026/12/photo.png', 'content/images')
    );
    expect(familyKeyOf('content/images/2026/12/photo_o.png', 'content/images')).toBe(
      '2026/12/photo.png'
    );
  });

  it('keeps the whole path when no storage root is given, and ignores leading slashes', () => {
    expect(familyKeyOf('/2026/12/photo.png', undefined)).toBe('2026/12/photo.png');
  });

  it('keeps the path when it is not under the storage root', () => {
    expect(familyKeyOf('elsewhere/photo.png', 'content/images')).toBe('elsewhere/photo.png');
  });
});
