import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fingerprintEveryPicture, type PictureAnswer } from '../../src/reader/pictures-in-file.js';
import * as bytes from '../support/picture-bytes.js';
import { solidPng } from '../support/solid-png.js';

// False alarms: an ordinary picture, or bytes after one, must never be refused as a broken second
// picture. The fingerprint here is the structure stand-in (the real one needs the decoder); a refusal
// comes from the walk alone, which is what this rule is about.

const stand = async (picture: Buffer): Promise<PictureAnswer> => ({
  ok: true,
  prints: [{ hash: `H${picture.length}`, quality: 1 }],
});

/** A JPEG whose APP1 segment holds a whole JPEG thumbnail, as a camera writes one. */
function jpegWithThumbnail(): Buffer {
  const thumb = bytes.jpeg();
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), thumb]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, body.length + 2]), body]);
  const photo = bytes.jpeg();
  return Buffer.concat([photo.subarray(0, 2), app1, photo.subarray(2)]);
}

/** Deterministic pseudo-random bytes: stand-in for compressed data (video, PNG data) after a picture. */
function noise(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

const ordinary: [string, Buffer][] = [
  ['png', bytes.png()],
  ['jpeg', bytes.jpeg()],
  ['jpeg with an EXIF thumbnail', jpegWithThumbnail()],
  ['gif, 1 frame', bytes.gif(1)],
  ['gif, 3 frames', bytes.gif(3)],
  ['webp', bytes.webp()],
  ['animated webp', bytes.animatedWebp()],
  ['png 64x64', solidPng(64, 64, 1)],
  ['png 300x200', solidPng(300, 200, 2)],
  [
    'repository fixture clean.png',
    readFileSync(
      new URL('../../../../adapters/scanning-storage/test/fixtures/clean.png', import.meta.url)
    ),
  ],
];

describe('ordinary pictures are never refused as a broken second picture', () => {
  it.each(ordinary)('takes %s alone and with bytes after it', async (_name, picture) => {
    expect((await fingerprintEveryPicture(picture, stand)).ok).toBe(true);
    const after = await fingerprintEveryPicture(Buffer.concat([picture, noise(1 << 20, 7)]), stand);
    expect(after.ok).toBe(true);
  });

  it('takes every ordinary picture in a row, none refused', async () => {
    let refused = 0;
    for (const [, picture] of ordinary) {
      for (const [, next] of ordinary) {
        const result = await fingerprintEveryPicture(Buffer.concat([picture, next]), stand);
        if (!result.ok) refused += 1;
      }
    }
    expect(refused).toBe(0);
  });

  it('refuses none of 40 MiB of compressed-looking bytes behind a picture', async () => {
    let refused = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const result = await fingerprintEveryPicture(
        Buffer.concat([bytes.png(), noise(1 << 20, seed * 7919)]),
        stand
      );
      if (!result.ok) refused += 1;
    }
    expect(refused).toBe(0);
  });
});
