import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { JPEG_BYTES, GIF_BYTES, WEBP_BYTES, pngBytes } from '../helpers/real-images.mjs';
import * as bytes from '../helpers/media-bytes.mjs';

const require = createRequire(import.meta.url);
const { IMAGE_KIND, recognisedImageKind, isRecognisedImage } = require('../../src/image-kind.js');
const { buildNotImageRefusedError } = require('../../src/refusal-error.js');
const { ScannerMetrics, REFUSAL_REASONS } = require('../../src/metrics.js');
const sharp = require('sharp');
const GhostErrors = require('@tryghost/errors');

// The decoder's own list (pdq.js RASTER_FORMATS). The accepted kinds must be a
// subset of what it reads, so this is checked against the decoder itself below.
const DECODER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif']);

const TIFF_LITTLE = Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(24)]);
const TIFF_BIG = Buffer.concat([Buffer.from('MM\0*', 'latin1'), Buffer.alloc(24)]);

describe('recognisedImageKind: the kinds the image check decodes, by their own bytes', () => {
  it.each([
    ['PNG', pngBytes('kind'), IMAGE_KIND.PNG],
    ['JPEG', JPEG_BYTES, IMAGE_KIND.JPEG],
    ['GIF', GIF_BYTES, IMAGE_KIND.GIF],
    ['WebP', WEBP_BYTES, IMAGE_KIND.WEBP],
    ['little-endian TIFF', TIFF_LITTLE, IMAGE_KIND.TIFF],
    ['big-endian TIFF', TIFF_BIG, IMAGE_KIND.TIFF],
    ['AVIF', bytes.stillImageBytes('avif'), IMAGE_KIND.HEIF],
    ['HEIC still image', bytes.stillImageBytes('heic'), IMAGE_KIND.HEIF],
    ['a Uint8Array of a PNG', new Uint8Array(pngBytes('kind')), IMAGE_KIND.PNG],
  ])('names %s from its bytes', (_label, buffer, kind) => {
    expect(recognisedImageKind(buffer)).toBe(kind);
    expect(isRecognisedImage(buffer)).toBe(true);
  });

  it.each([
    [
      'an SVG, which the check does not decode',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    ],
    [
      'an ICO, which the check does not decode',
      Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(32)]),
    ],
    ['a PDF', bytes.pdfBytes()],
    ['a zip', bytes.zipBytes()],
    ['plain text', bytes.textBytes()],
    ['an MP4 that claims no image brand', bytes.mp4Bytes()],
    ['an empty buffer', Buffer.alloc(0)],
    ['a truncated PNG signature', pngBytes('kind').subarray(0, 5)],
    ['a string', 'GIF89a'],
    ['undefined', undefined],
  ])('is not an image for %s', (_label, input) => {
    expect(recognisedImageKind(input)).toBeNull();
    expect(isRecognisedImage(input)).toBe(false);
  });

  it('ignores the name and the declared type: the bytes alone decide', () => {
    const pdf = bytes.pdfBytes();
    expect(isRecognisedImage(pdf)).toBe(false);
    expect(isRecognisedImage(Buffer.concat([pngBytes('kind'), Buffer.from('.pdf')]))).toBe(true);
  });

  it('keeps bytes with an image signature the decoder cannot read: they are still images here', () => {
    const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(40, 1)]);
    expect(recognisedImageKind(corrupt)).toBe(IMAGE_KIND.JPEG);
  });
});

describe('a file that names a picture brand is a picture', () => {
  // Read from the brand register (mp4ra.org) and the HEIF and AVIF texts, as
  // media-kind.md records; written out here so that dropping one is seen.
  const NAMED =
    '1pic avci avcs evbi evbs evmi evms heic heim heis heix hevc hevm hevs hevx jpeg jpgs mif1 ' +
    'mif2 mif3 msf1 pred tmap vvic vvis avif avis avio MA1A MA1B miaf MiAB MiAC MiAn MiBu MiCm ' +
    'MiHA MiHB MiHE MiPr j2ki j2is j2ks jxsi jxss jaii heoi jpoi vvoi';

  it.each(NAMED.split(' '))('%s, as the first brand and as a compatible one', (brand) => {
    expect(recognisedImageKind(bytes.isoFileBytes({ first: brand }))).toBe(IMAGE_KIND.HEIF);
    const compatible = bytes.isoFileBytes({ first: 'isom', compatible: ['iso2', brand] });
    expect(recognisedImageKind(compatible)).toBe(IMAGE_KIND.HEIF);
  });

  it('is found in an ftyp box with a 64-bit size, and in one that is not the first box', () => {
    const plain = bytes.isoFileBytes({ first: 'isom', compatible: ['heic'] });
    const sizeOfFileType = plain.readUInt32BE(0);
    const longSize = Buffer.alloc(8);
    longSize.writeBigUInt64BE(BigInt(sizeOfFileType + 8));
    const long = Buffer.concat([
      Buffer.from([0, 0, 0, 1]),
      plain.subarray(4, 8),
      longSize,
      plain.subarray(8),
    ]);
    expect(isRecognisedImage(long)).toBe(true);
    expect(isRecognisedImage(Buffer.concat([bytes.box('free'), plain]))).toBe(true);
  });

  it('is assumed in an ftyp box longer than any real one, which is not read through', () => {
    const many = (count) =>
      bytes.isoFileBytes({ first: 'isom', compatible: Array(count).fill('mp42') });
    expect(isRecognisedImage(many(1020))).toBe(false);
    expect(isRecognisedImage(many(1021))).toBe(true);
    // Declares four gigabytes and holds 64 million bytes: answered at once.
    const huge = Buffer.concat([
      Buffer.from('\xff\xff\xff\xffftypisom', 'latin1'),
      Buffer.alloc(64e6),
    ]);
    const started = performance.now();
    expect(isRecognisedImage(huge)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('is not found in the version number between the brands, or outside the ftyp box', () => {
    const version = bytes.isoFileBytes({ first: 'isom', compatible: ['mp42'] });
    version.write('heic', 12, 'latin1');
    expect(isRecognisedImage(version)).toBe(false);
    const elsewhere = Buffer.concat([
      bytes.isoFileBytes({ first: 'isom', compatible: ['mp42'] }),
      bytes.box('free', Buffer.from('heicavif', 'latin1')),
    ]);
    expect(isRecognisedImage(elsewhere)).toBe(false);
  });
});

describe('the accepted kinds are readable by the decoder the check uses', () => {
  it.each([
    ['PNG', pngBytes('kind', 64)],
    ['JPEG', JPEG_BYTES],
    ['GIF', GIF_BYTES],
    ['WebP', WEBP_BYTES],
  ])('%s decodes to a format the check accepts', async (_label, buffer) => {
    const meta = await sharp(buffer, { failOn: 'error' }).metadata();
    expect(DECODER_FORMATS.has(meta.format)).toBe(true);
    expect(isRecognisedImage(buffer)).toBe(true);
  });

  it('an AVIF the decoder encodes is accepted as a HEIF image', async () => {
    const avif = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#336699' },
    })
      .avif()
      .toBuffer();
    expect(recognisedImageKind(avif)).toBe(IMAGE_KIND.HEIF);
  });
});

describe('the refusal for a file that is not an image', () => {
  it('is a typed UnsupportedMediaTypeError with a 415 status', () => {
    const error = buildNotImageRefusedError(GhostErrors);
    expect(error).toBeInstanceOf(GhostErrors.UnsupportedMediaTypeError);
    expect(error.statusCode).toBe(415);
    expect(error.message).toBe('NOT_IMAGE_REFUSED_MESSAGE_PLACEHOLDER');
  });

  it('is a declared metrics reason, counted under its own label', () => {
    expect(REFUSAL_REASONS).toContain('not-image');
    const metrics = new ScannerMetrics({ tenant: 'TENANT_PLACEHOLDER' });
    metrics.recordRefusal('not-image');
    const text = metrics.render();
    expect(text).toContain('reason="not-image"} 1');
    expect(text).toContain('reason="video-audio"} 0');
  });
});
