import { pngBytes } from '../helpers/real-images.mjs';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeStorageBase } from '../helpers/fake-storage-base.mjs';
import { FakeWrappedAdapter } from '../helpers/fake-wrapped-adapter.mjs';

// workspace#6248: a picture on an approved-list trial site is stored without a
// verdict. Everything else keeps the closed default. The entry file is loaded
// for real, with the same doubles as entry-verdict-source.test.mjs.
const require = createRequire(import.meta.url);
const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const NodeModule = require('node:module');
const originalLoad = NodeModule._load;
const WRAPPED_PATH = path.join(SRC_DIR, 'FakeAdapter');
NodeModule._load = function patchedLoad(request, ...rest) {
  if (request === 'ghost-storage-base') {
    return { StorageBase: FakeStorageBase };
  }
  if (request === WRAPPED_PATH) {
    return FakeWrappedAdapter;
  }
  return originalLoad.call(this, request, ...rest);
};
afterAll(() => {
  NodeModule._load = originalLoad;
});

const EntryAdapter = require('../../src/ScanningStorageAdapter.js');
const { resolveVerdictSource, TRUSTED_PICTURES } = require('../../src/verdict-source.js');

const PICTURE = pngBytes('trusted-picture-bytes');
const NOT_A_PICTURE = Buffer.from('plainly not a picture, just text');

let tmpDir;
let logged;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-pictures-test-'));
  logged = [];
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function build(extra = {}) {
  return new EntryAdapter({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'wrapped' },
    quarantinePath: path.join(tmpDir, 'quarantine'),
    holdRetryMs: 20,
    holdLogger: { error: (...args) => logged.push(args.join(' ')) },
    ...extra,
  });
}

describe('trusted-pictures: the source it selects', () => {
  it('selects no verdict and marks the instance trusted, only for the exact value', () => {
    const source = resolveVerdictSource({ verdictSource: TRUSTED_PICTURES });
    expect(source.trustedPictures).toBe(true);
    expect(source.refuseUploadsReason).toBeNull();
  });

  it.each(['', 'Trusted-Pictures', 'trusted-pictures ', 'true', 'production-trusted'])(
    'treats %j as unconfigured, so a typo cannot open the gate',
    (verdictSource) => {
      const source = resolveVerdictSource({ verdictSource });
      expect(source.trustedPictures).toBeUndefined();
      expect(source.refuseUploadsReason).toBe('SCANNER_UNCONFIGURED');
    }
  );
});

describe('trusted-pictures: uploads', () => {
  // workspace#6248: the size and pixel limits still apply with no verdict asked.
  it('declines a picture over the byte limit, and stores nothing', async () => {
    const adapter = build({ verdictSource: TRUSTED_PICTURES });
    // A valid picture whose image-data chunk (after IHDR, at byte 33) takes it past 64 MiB.
    const textLen = 64 * 1024 * 1024;
    const textChunk = Buffer.alloc(8 + textLen + 4);
    textChunk.writeUInt32BE(textLen, 0);
    textChunk.write('IDAT', 4, 'ascii');
    const oversize = Buffer.concat([PICTURE.subarray(0, 33), textChunk, PICTURE.subarray(33)]);
    await expect(adapter.saveRaw(oversize, '2026/12/big.png')).rejects.toBeDefined();
    expect(adapter.wrapped.savedRaw).toEqual([]);
    // The picture has bytes after its end, so main's picture check refuses it
    // before the limits are reached: refused, logged, nothing stored.
    expect(logged.join('\n')).toContain('UPLOAD_REFUSED_');
  });

  it('declines a picture over the pixel limit, and stores nothing', async () => {
    const adapter = build({ verdictSource: TRUSTED_PICTURES });
    const side = 10001; // 100,020,001 pixels, over the 100,000,000 limit
    const header = Buffer.from(PICTURE);
    header.writeUInt32BE(side, 16);
    header.writeUInt32BE(side, 20);
    await expect(adapter.saveRaw(header, '2026/12/wide.png')).rejects.toBeDefined();
    expect(adapter.wrapped.savedRaw).toEqual([]);
  });

  it('stores a picture with no verdict asked, and returns its URL', async () => {
    const adapter = build({ verdictSource: TRUSTED_PICTURES });
    await expect(adapter.saveRaw(PICTURE, '2026/12/trusted.png')).resolves.toMatch(/trusted\.png$/);
    expect(adapter.wrapped.savedRaw).toHaveLength(1);
  });

  it('refuses something that is not a picture, and stores nothing', async () => {
    const adapter = build({ verdictSource: TRUSTED_PICTURES });
    await expect(adapter.saveRaw(NOT_A_PICTURE, '2026/12/text.png')).rejects.toBeDefined();
    expect(adapter.wrapped.savedRaw).toEqual([]);
  });

  it('control: without the value, the same picture is refused as before', async () => {
    const adapter = build();
    await expect(adapter.saveRaw(PICTURE, '2026/12/trusted.png')).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(adapter.wrapped.savedRaw).toEqual([]);
    expect(logged.join('\n')).toContain('UPLOAD_REFUSED_SCANNER_UNCONFIGURED');
  });
});

describe('trusted-pictures: the limit check', () => {
  it('measures the pixel limit from the header, and the byte limit', async () => {
    const { pictureExceedsLimits } = require('../../src/pdq.js');
    expect(await pictureExceedsLimits(PICTURE)).toBe(false);
    expect(await pictureExceedsLimits(PICTURE, { maxPixels: 4 })).toBe(true);
    expect(await pictureExceedsLimits(PICTURE, { maxBytes: 10 })).toBe(true);
    expect(await pictureExceedsLimits(Buffer.alloc(0))).toBe(true);
  });
});
