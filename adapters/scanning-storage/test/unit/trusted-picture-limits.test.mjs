import { pngBytes } from '../helpers/real-images.mjs';
import { describe, expect, it } from 'vitest';
import { MAX_IMAGE_BYTES, pictureExceedsLimits } from '../../src/pdq.js';

// workspace#6248: a trusted-pictures instance stores a picture with no verdict
// asked, so the size and pixel limits are checked on their own.
describe('pictureExceedsLimits (trusted-pictures limits)', () => {
  it('flags a buffer over the byte limit', async () => {
    const over = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    expect(await pictureExceedsLimits(over)).toBe(true);
  });

  it('flags a picture over the pixel limit', async () => {
    const picture = pngBytes();
    expect(await pictureExceedsLimits(picture, { maxPixels: 1 })).toBe(true);
  });

  it('passes a small picture under both limits', async () => {
    const picture = pngBytes();
    expect(await pictureExceedsLimits(picture)).toBe(false);
  });

  it('fails closed on an empty buffer', async () => {
    expect(await pictureExceedsLimits(Buffer.alloc(0))).toBe(true);
  });
});
