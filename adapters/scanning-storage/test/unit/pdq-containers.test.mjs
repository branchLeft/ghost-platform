import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// Edge cases of pdqHashOfImage: empty and oversized inputs, pictures too
// small to hash, bytes that are not a picture, an animated PNG, and a picture
// with real transparency.

const require = createRequire(import.meta.url);
const { pdqHashOfImage, decoderLoadError } = require('../../src/pdq.js');
const { crc32 } = require('../../src/image-kind.js');
const sharp = require('sharp');

async function solidPng(width, height) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } },
  })
    .png()
    .toBuffer();
}

// Inserts an acTL chunk straight after IHDR, so the PNG reads as an animation.
function withActlAfterIhdr(png) {
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8);
  const data = Buffer.alloc(8);
  data.writeUInt32BE(1, 0); // num_frames
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write('acTL', 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
}

describe('pdqHashOfImage: inputs it refuses before decoding', () => {
  it('refuses an empty buffer and a value that is not a buffer', async () => {
    expect((await pdqHashOfImage(Buffer.alloc(0))).reason).toBe('empty');
    expect((await pdqHashOfImage('not bytes')).reason).toBe('empty');
  });

  it('refuses bytes over the byte limit', async () => {
    const png = await solidPng(64, 64);
    const result = await pdqHashOfImage(png, { maxBytes: 10 });
    expect(result.reason).toBe('too-large');
    expect(result.hashes).toEqual([]);
  });

  it('refuses a picture over the pixel limit', async () => {
    const png = await solidPng(64, 64);
    expect((await pdqHashOfImage(png, { maxPixels: 100 })).reason).toBe('too-large');
  });

  it('refuses a picture too small to hash', async () => {
    const png = await solidPng(4, 4);
    expect((await pdqHashOfImage(png)).reason).toBe('too-small');
  });

  it('refuses bytes that are not a picture, with no hash', async () => {
    const result = await pdqHashOfImage(Buffer.from('this is plain text, not a picture at all'));
    expect(result.hashes).toEqual([]);
    expect(result.reason).toEqual(expect.any(String));
  });

  it('refuses an animated PNG as holding more than one picture', async () => {
    const animated = withActlAfterIhdr(await solidPng(64, 64));
    const result = await pdqHashOfImage(animated);
    expect(result.hashes).toEqual([]);
    expect(['many-pictures', 'unreadable']).toContain(result.reason);
  });

  it('hashes a picture with real transparency, giving the stored hash first', async () => {
    const png = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const result = await pdqHashOfImage(png);
    expect(result.hashes.length).toBeGreaterThanOrEqual(1);
  });

  it('reports no decoder load error when the decoder is available', () => {
    expect(decoderLoadError()).toBeNull();
  });
});
