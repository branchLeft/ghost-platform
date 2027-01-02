import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeStorageBase } from '../helpers/fake-storage-base.mjs';
import {
  FakeWrappedAdapter,
  makeLoadWrappedAdapterClass,
} from '../helpers/fake-wrapped-adapter.mjs';
import sharpLib from 'sharp';

// Adapter-level: what is stored for a picture (metadata removed), a picture
// with bytes after its end (refused before anything is written), and an upload
// refused because this site's holds are full.

const require = createRequire(import.meta.url);
const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js');
const { FakeVerdictClient } = require('../../src/verdict-client.js');
const { SafetyPolicy } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
const { digestBytes } = require('../../src/pdq.js');
const { ScannerMetrics } = require('../../src/metrics.js');
const { crc32 } = require('../../src/image-kind.js');
const GhostErrors = require('@tryghost/errors');

// Real PNGs from the decoder, so the walk sees a genuine structure.
async function realPng(red) {
  return sharpLib({
    create: { width: 64, height: 64, channels: 3, background: { r: red, g: 40, b: 40 } },
  })
    .png()
    .toBuffer();
}

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scanning-picture-bytes-test-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const keyByDigest = async (buffer) => ({
  hash: require('node:crypto').createHash('sha256').update(buffer).digest('hex'),
});

function buildAdapter({ unavailable = [], holdMaxFiles, holdMaxBytes } = {}) {
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  const verdictClient = new FakeVerdictClient({ unavailable });
  const metrics = new ScannerMetrics();
  const refusals = [];
  const realRefusal = metrics.recordRefusal.bind(metrics);
  metrics.recordRefusal = (reason) => {
    refusals.push(reason);
    realRefusal(reason);
  };
  const logged = [];
  const computeDigest = vi.fn(digestBytes);
  const options = {
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'media' },
    quarantinePath: path.join(tmpDir, 'quarantine'),
    checks: [
      createPdqKnownMaterialCheck(verdictClient, {
        computeVerdictKey: keyByDigest,
        computeDigest,
        metrics,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest,
    metrics,
    holdRetryMs: 20,
    holdLogger: { error: (...args) => logged.push(args.map(String).join(' ')) },
    allowVideoAudio: true,
    allowNonImage: true,
  };
  if (holdMaxFiles !== undefined) options.holdMaxFiles = holdMaxFiles;
  if (holdMaxBytes !== undefined) options.holdMaxBytes = holdMaxBytes;
  const instance = new Adapter(options);
  return { instance, logged, refusals };
}

const storedCount = (instance) => instance.wrapped.savedRaw.length + instance.wrapped.saved.length;

// Inserts a tEXt chunk straight after IHDR.
function withTextAfterIhdr(png) {
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8);
  const data = Buffer.from('Comment\0made by a camera', 'latin1');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write('tEXt', 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
}

describe('storing a picture: metadata removed, trailing bytes refused', () => {
  it('stores a picture with its text metadata removed', async () => {
    const { instance } = buildAdapter();
    const png = withTextAfterIhdr(await realPng(10));
    expect(png.includes(Buffer.from('tEXt', 'latin1'))).toBe(true);
    await instance.saveRaw(png, '2026/10/clean.png');
    const stored = instance.wrapped.savedRaw[0].buffer;
    expect(stored.includes(Buffer.from('tEXt', 'latin1'))).toBe(false);
    expect(stored.includes(Buffer.from('IHDR', 'latin1'))).toBe(true);
  });

  it('refuses a picture with bytes after its end, stores nothing, and counts it as not an image', async () => {
    const { instance, refusals } = buildAdapter();
    const smuggled = Buffer.concat([await realPng(20), Buffer.from('tail appended after IEND')]);
    await expect(instance.saveRaw(smuggled, '2026/10/bad.png')).rejects.toBeDefined();
    expect(storedCount(instance)).toBe(0);
    expect(refusals).toContain('not-image');
  });
});

describe('an upload refused because this site is holding its limit of files', () => {
  it('is refused with a maintenance error and logged, and another upload is not', async () => {
    const first = await realPng(30);
    const second = await realPng(60);
    const { instance, logged } = buildAdapter({
      unavailable: [digestBytes(first), digestBytes(second)],
      holdMaxFiles: 1,
    });
    await instance.saveRaw(first, '2026/10/one.png');
    const error = await instance.saveRaw(second, '2026/10/two.jpg').then(
      () => null,
      (caught) => caught
    );
    expect(error).toBeInstanceOf(GhostErrors.MaintenanceError);
    expect(logged.some((line) => line.includes('UPLOAD_REFUSED_HOLD_FULL'))).toBe(true);
  });
});

describe('save() hands the wrapped adapter the stored bytes, not the bytes as sent', () => {
  it('gives the wrapped save() a file with its metadata removed', async () => {
    const { instance } = buildAdapter();
    const sent = withTextAfterIhdr(await realPng(90));
    expect(sent.includes(Buffer.from('tEXt', 'latin1'))).toBe(true);
    const upload = path.join(tmpDir, 'upload-metadata.png');
    await fs.writeFile(upload, sent);
    await instance.save({ name: 'photo.png', path: upload }, undefined);
    const handed = instance.wrapped.saved[0].file;
    const given = await fs.readFile(handed.path);
    expect(given.includes(Buffer.from('tEXt', 'latin1'))).toBe(false);
    expect(given.includes(Buffer.from('IHDR', 'latin1'))).toBe(true);
  });
});

describe('the hold limit holds under concurrent uploads', () => {
  it('accepts exactly the limit when twenty uploads of new bytes arrive at once', async () => {
    const uploads = [];
    for (let red = 1; red <= 20; red += 1) uploads.push(await realPng(red));
    const { instance } = buildAdapter({
      unavailable: uploads.map((buffer) => digestBytes(buffer)),
      holdMaxFiles: 1,
    });
    const results = await Promise.allSettled(
      uploads.map((buffer, i) => instance.saveRaw(buffer, `2026/11/c${i}.png`))
    );
    const accepted = results.filter((result) => result.status === 'fulfilled');
    expect(accepted).toHaveLength(1);
    expect(instance.hold.entries.size).toBe(1);
  });
});

describe('save() of a picture with nothing to strip', () => {
  it('hands the wrapped save() the bytes unchanged', async () => {
    const { instance } = buildAdapter();
    const sent = await realPng(120);
    const upload = path.join(tmpDir, 'upload-clean.png');
    await fs.writeFile(upload, sent);
    await instance.save({ name: 'clean.png', path: upload }, undefined);
    expect((await fs.readFile(instance.wrapped.saved[0].file.path)).equals(sent)).toBe(true);
  });
});

describe('the hold byte limit holds under concurrent uploads', () => {
  it('counts bytes still being written against the limit', async () => {
    const first = await realPng(101);
    const second = await realPng(102);
    const limit = Math.max(first.length, second.length) + 1;
    const { instance } = buildAdapter({
      unavailable: [digestBytes(first), digestBytes(second)],
      holdMaxBytes: limit,
    });
    const results = await Promise.allSettled([
      instance.saveRaw(first, '2026/11/b1.png'),
      instance.saveRaw(second, '2026/11/b2.png'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('identical bytes held twice at once share one verdict', () => {
  it('holds the same picture from two concurrent uploads as one entry', async () => {
    const picture = await realPng(130);
    const { instance } = buildAdapter({ unavailable: [digestBytes(picture)] });
    const results = await Promise.allSettled([
      instance.saveRaw(picture, '2026/11/same-a.png'),
      instance.saveRaw(picture, '2026/11/same-b.png'),
    ]);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(instance.hold.entries.size).toBe(1);
  });
});
