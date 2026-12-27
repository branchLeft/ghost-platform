// The key an upload is asked about: a PDQ perceptual hash of the picture, the
// canonical base64 of 32 bytes, from the vendored pdq-ts pixel-to-hash port.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  asJpeg,
  resizedPng,
  texturedPng,
  avifMarkedAsSequence,
  twoPagePicture,
  withAnimationControl,
} from '../helpers/pictures';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDORED = path.resolve(HERE, '../../src/pdq-ts');
const { pdqHashOfImage, digestBytes, REASON, CANNOT_JUDGE_REASONS, MAX_IMAGE_PIXELS } =
  require('../../src/pdq.js') as {
    pdqHashOfImage: (
      buffer: Buffer,
      options?: { maxBytes?: number; maxPixels?: number; firstPictureOnly?: boolean }
    ) => Promise<{ hashes: string[]; quality: number | null; reason: string | null }>;
    digestBytes: (buffer: Buffer) => string;
    REASON: Record<
      | 'EMPTY'
      | 'TOO_LARGE'
      | 'NOT_AN_IMAGE'
      | 'TOO_SMALL'
      | 'DECODER_UNAVAILABLE'
      | 'MANY_PICTURES'
      | 'UNREADABLE',
      string
    >;
    CANNOT_JUDGE_REASONS: Set<string>;
    MAX_IMAGE_PIXELS: number;
  };
const { hammingDistance, HASH_BYTES } = require('../../src/pdq-ts') as {
  hammingDistance: (a: Uint8Array, b: Uint8Array) => number;
  HASH_BYTES: number;
};

// What content-safety's `parsePdqHash` accepts (src/pdq-hash.ts there): the
// canonical base64 of exactly 32 bytes, and nothing else. Kept in step by hand;
// the hash source's own request body takes no other shape.
function acceptedByParsePdqHash(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
}

// The reference's own thresholds, for context: a match is at most 31 bits apart;
// a copy of the same picture is far closer than that.
const MATCH_DISTANCE = 31;
const SAME_PICTURE_DISTANCE = 10;

async function distance(a: Buffer, b: Buffer): Promise<number> {
  const [first, second] = await Promise.all([pdqHashOfImage(a), pdqHashOfImage(b)]);
  expect(first.hashes[0] ?? null).not.toBeNull();
  expect(second.hashes[0] ?? null).not.toBeNull();
  return hammingDistance(
    Buffer.from(first.hashes[0] ?? '', 'base64'),
    Buffer.from(second.hashes[0] ?? '', 'base64')
  );
}

describe('the vendored pdq-ts is the pinned one', () => {
  const pin = JSON.parse(readFileSync(path.join(VENDORED, 'PIN.json'), 'utf8')) as {
    commit: string;
    sha256: Record<string, string>;
  };

  it('pins a commit and a digest for every file', () => {
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(pin.sha256).sort()).toEqual(
      ['LICENSE', 'NOTICE', 'dct-table.js', 'hash.js', 'index.js', 'pdq.js'].sort()
    );
  });

  it.each(['LICENSE', 'NOTICE', 'dct-table.js', 'hash.js', 'index.js', 'pdq.js'])(
    'holds %s to its recorded SHA-256',
    (file) => {
      const actual = createHash('sha256')
        .update(readFileSync(path.join(VENDORED, file)))
        .digest('hex');
      expect(actual).toBe(pin.sha256[file]);
    }
  );

  it('ships the licence and the notice of Meta, whose algorithm it is', () => {
    const licence = readFileSync(path.join(VENDORED, 'LICENSE'), 'utf8');
    const notice = readFileSync(path.join(VENDORED, 'NOTICE'), 'utf8');
    expect(licence).toMatch(/Redistribution and use in source and binary forms/);
    expect(`${licence}\n${notice}`).toMatch(/Meta Platforms, Inc\. and affiliates/);
  });
});

describe('pdqHashOfImage', () => {
  it('gives the canonical base64 of 32 bytes, which content-safety accepts', async () => {
    const result = await pdqHashOfImage(await texturedPng(1));
    expect(result.reason).toBeNull();
    expect(result.hashes[0] ?? null).not.toBeNull();
    expect(acceptedByParsePdqHash(result.hashes[0] ?? null)).toBe(true);
    expect(Buffer.from(result.hashes[0] ?? '', 'base64')).toHaveLength(HASH_BYTES);
  });

  it('is not a SHA-256 digest of the bytes, which content-safety refuses', async () => {
    const picture = await texturedPng(1);
    expect(acceptedByParsePdqHash(digestBytes(picture))).toBe(false);
  });

  it('is deterministic', async () => {
    const picture = await texturedPng(2);
    expect((await pdqHashOfImage(picture)).hashes[0] ?? null).toBe(
      (await pdqHashOfImage(picture)).hashes[0] ?? null
    );
  });

  it('holds the hashes of the two committed pictures', async () => {
    const clean = readFileSync(path.resolve(HERE, '../fixtures/clean.png'));
    const bad = readFileSync(path.resolve(HERE, '../fixtures/bad.png'));
    expect((await pdqHashOfImage(clean)).hashes[0] ?? null).toBe(
      'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ='
    );
    expect((await pdqHashOfImage(bad)).hashes[0] ?? null).toBe(
      'ETQAABE0E6AAABE0LEsRNBE0ETSCAFVLAAAZDBE0AX4='
    );
  });

  it('control: a smaller copy of a picture is a near match of the original', async () => {
    const original = await texturedPng(3, 256);
    for (const side of [128, 192, 224]) {
      const copy = await resizedPng(original, side);
      // Different bytes, so a digest of them cannot match.
      expect(digestBytes(copy)).not.toBe(digestBytes(original));
      expect(await distance(original, copy)).toBeLessThanOrEqual(SAME_PICTURE_DISTANCE);
    }
  });

  it('control: an enlarged copy of a picture is still a match of the original', async () => {
    // Enlarging moves more bits than shrinking does, for the reference too; the
    // reference's own threshold for the same picture is what holds.
    const original = await texturedPng(3, 256);
    for (const side of [320, 512]) {
      expect(await distance(original, await resizedPng(original, side))).toBeLessThanOrEqual(
        MATCH_DISTANCE
      );
    }
  });

  it('control: a recompressed copy of a picture is a near match of the original', async () => {
    const original = await texturedPng(3, 256);
    expect(await distance(original, await asJpeg(original, 75))).toBeLessThanOrEqual(
      SAME_PICTURE_DISTANCE
    );
  });

  it('control: a large picture is brought to the reference size and still matches its small copy', async () => {
    const original = await texturedPng(4, 256);
    const large = await resizedPng(original, 1024);
    expect(await distance(original, large)).toBeLessThanOrEqual(MATCH_DISTANCE);
  });

  it('control: an unrelated picture is not a match', async () => {
    const one = await texturedPng(5);
    for (const seed of [6, 7, 8]) {
      expect(await distance(one, await texturedPng(seed))).toBeGreaterThan(MATCH_DISTANCE);
    }
  });
});

describe('bytes that have no hash', () => {
  const none = (reason: string) => ({ hashes: [], quality: null, reason });

  it.each([
    ['nothing', Buffer.alloc(0), REASON.EMPTY],
    ['text', Buffer.from('not a picture at all'), REASON.UNREADABLE],
    ['a template', Buffer.from('{{{body}}}'), REASON.UNREADABLE],
    [
      'an SVG, which is a document and not a raster picture',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>'),
      REASON.NOT_AN_IMAGE,
    ],
    [
      'a PNG signature with nothing after it',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      REASON.UNREADABLE,
    ],
  ])('gives none for %s', async (_label, bytes, reason) => {
    expect(await pdqHashOfImage(bytes)).toEqual(none(reason));
  });

  it('gives none for a truncated picture', async () => {
    const picture = await texturedPng(9);
    const result = await pdqHashOfImage(picture.subarray(0, Math.floor(picture.length / 2)));
    expect(result.hashes[0] ?? null).toBeNull();
  });

  it('gives none for something that is not a buffer', async () => {
    expect((await pdqHashOfImage('text' as unknown as Buffer)).hashes[0] ?? null).toBeNull();
    expect((await pdqHashOfImage(null as unknown as Buffer)).hashes[0] ?? null).toBeNull();
  });

  it('gives none for a picture too small to hash', async () => {
    const tiny = await texturedPng(10, 4);
    expect(await pdqHashOfImage(tiny)).toEqual(none(REASON.TOO_SMALL));
  });

  it('gives none for bytes over the size bound, and says so', async () => {
    const picture = await texturedPng(11);
    expect(await pdqHashOfImage(picture, { maxBytes: picture.length - 1 })).toEqual(
      none(REASON.TOO_LARGE)
    );
    expect(
      (await pdqHashOfImage(picture, { maxBytes: picture.length })).hashes[0] ?? null
    ).not.toBeNull();
  });

  it('gives none for a picture over the pixel bound, without decoding it', async () => {
    const picture = await texturedPng(12, 64);
    expect(await pdqHashOfImage(picture, { maxPixels: 64 * 64 - 1 })).toEqual(
      none(REASON.TOO_LARGE)
    );
    expect(MAX_IMAGE_PIXELS).toBeGreaterThan(0);
  });

  it('never rejects, whatever it is given', async () => {
    for (const value of [undefined, 0, {}, [], Buffer.from([0xff, 0xd8, 0xff])]) {
      await expect(pdqHashOfImage(value as unknown as Buffer)).resolves.toMatchObject({
        hashes: [],
      });
    }
  });
});

describe('pictures with transparency', () => {
  const sharpDecoder = require('sharp') as typeof import('sharp').default;
  const SIDE = 128;
  const PIXELS = SIDE * SIDE;

  // A binary transparency made in code: opaque where the seeded texture is light.
  async function alphaOf(seed: number): Promise<Buffer> {
    const grey = await sharpDecoder(await texturedPng(seed, SIDE))
      .greyscale()
      .raw()
      .toBuffer();
    return Buffer.from(grey.map((value) => (value > 128 ? 255 : 0)));
  }

  // One colour everywhere, with the given transparency.
  async function holePng(alpha: Buffer, colour: number): Promise<Buffer> {
    const raw = Buffer.alloc(PIXELS * 4);
    for (let i = 0; i < PIXELS; i += 1) {
      raw[i * 4] = colour;
      raw[i * 4 + 1] = colour;
      raw[i * 4 + 2] = colour;
      raw[i * 4 + 3] = alpha.readUInt8(i);
    }
    return sharpDecoder(raw, { raw: { width: SIDE, height: SIDE, channels: 4 } })
      .png()
      .toBuffer();
  }

  // The same picture as a reader draws it on an opaque background. The
  // transparency is 0 or 255 only, so the drawing is exact.
  async function drawnOn(alpha: Buffer, colour: number, background: number): Promise<Buffer> {
    const raw = Buffer.alloc(PIXELS * 3);
    for (let i = 0; i < PIXELS; i += 1) {
      const value = alpha[i] === 255 ? colour : background;
      raw[i * 3] = value;
      raw[i * 3 + 1] = value;
      raw[i * 3 + 2] = value;
    }
    return sharpDecoder(raw, { raw: { width: SIDE, height: SIDE, channels: 3 } })
      .png()
      .toBuffer();
  }

  const hashesOf = async (picture: Buffer): Promise<string[]> =>
    (await pdqHashOfImage(picture)).hashes;

  it('gives the stored pixels first, then the picture drawn on white and on black', async () => {
    const alpha = await alphaOf(31);
    const hashes = await hashesOf(await holePng(alpha, 0));
    const stored = await hashesOf(await drawnOn(Buffer.alloc(PIXELS, 255), 0, 255));
    expect(hashes[0]).toBe(stored[0]);
    expect(hashes).toEqual(
      expect.arrayContaining([
        (await hashesOf(await drawnOn(alpha, 0, 255)))[0],
        (await hashesOf(await drawnOn(alpha, 0, 0)))[0],
      ])
    );
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('gives the picture drawn on white for a picture that shows only on white', async () => {
    const alpha = await alphaOf(32);
    const hashes = await hashesOf(await holePng(alpha, 0));
    expect(hashes).toContain((await hashesOf(await drawnOn(alpha, 0, 255)))[0]);
  });

  it('gives the picture drawn on black for a picture that shows only on black', async () => {
    const alpha = await alphaOf(33);
    const hashes = await hashesOf(await holePng(alpha, 255));
    expect(hashes).toContain((await hashesOf(await drawnOn(alpha, 255, 0)))[0]);
  });

  it('keeps the drawings of a picture whose stored pixels are one uniform colour', async () => {
    const nothingVisible = Buffer.alloc(PIXELS, 0);
    const hashes = await hashesOf(await holePng(nothingVisible, 0));
    expect(hashes).toContain((await hashesOf(await drawnOn(nothingVisible, 0, 255)))[0]);
    expect(hashes).toContain((await hashesOf(await drawnOn(nothingVisible, 0, 0)))[0]);
  });

  it('gives one hash for a picture whose transparency is fully opaque, the same as the picture without one', async () => {
    const opaque = Buffer.alloc(PIXELS, 255);
    const hashes = await hashesOf(await holePng(opaque, 9));
    expect(hashes).toEqual([(await hashesOf(await drawnOn(opaque, 9, 255)))[0]]);
  });
});

// A file the check cannot judge whole: it holds more than one picture, or the
// decoder throws on it. Both are refused, not held, on a media upload.
describe('pictures the check cannot judge whole', () => {
  const sharpOfTheCheck = require('sharp') as typeof import('sharp').default;

  it.each(['gif', 'webp', 'tiff'] as const)(
    'refuses a two-page %s as many pictures, and hashes nothing',
    async (format) => {
      const result = await pdqHashOfImage(await twoPagePicture(format));
      expect(result).toEqual({ hashes: [], quality: null, reason: REASON.MANY_PICTURES });
    }
  );

  it.each(['avis', 'moov'] as const)(
    'refuses an AVIF that carries %s as many pictures, though the decoder reads one',
    async (mark) => {
      const sequence = await avifMarkedAsSequence(mark);
      expect((await sharpOfTheCheck(sequence).metadata()).pages).toBe(1);
      const result = await pdqHashOfImage(sequence);
      expect(result).toEqual({ hashes: [], quality: null, reason: REASON.MANY_PICTURES });
    }
  );

  it('control: a still AVIF is hashed', async () => {
    const still = await sharpOfTheCheck(await texturedPng(3))
      .avif()
      .toBuffer();
    expect((await pdqHashOfImage(still)).reason).toBeNull();
  });

  it('refuses an animated PNG as many pictures', async () => {
    const animated = withAnimationControl(await texturedPng(3));
    const result = await pdqHashOfImage(animated);
    expect(result).toEqual({ hashes: [], quality: null, reason: REASON.MANY_PICTURES });
  });

  it('control: a still PNG with the same pixels is hashed once', async () => {
    const result = await pdqHashOfImage(await texturedPng(3));
    expect(result.reason).toBeNull();
    expect(result.hashes).toHaveLength(1);
  });

  it('refuses a truncated picture as unreadable, not as a hold', async () => {
    const picture = await texturedPng(9);
    const result = await pdqHashOfImage(picture.subarray(0, Math.floor(picture.length / 2)));
    expect(result.hashes).toEqual([]);
    expect(result.reason).toBe(REASON.UNREADABLE);
  });

  it('marks exactly the two cannot-judge reasons, and no hold reason', () => {
    expect([...CANNOT_JUDGE_REASONS].sort()).toEqual(['many-pictures', 'unreadable']);
    expect(CANNOT_JUDGE_REASONS.has(REASON.DECODER_UNAVAILABLE)).toBe(false);
    expect(CANNOT_JUDGE_REASONS.has(REASON.TOO_SMALL)).toBe(false);
  });
});
