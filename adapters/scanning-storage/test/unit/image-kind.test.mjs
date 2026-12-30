import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { JPEG_BYTES, GIF_BYTES, WEBP_BYTES, pngBytes } from '../helpers/real-images.mjs';
import * as bytes from '../helpers/media-bytes.mjs';

const require = createRequire(import.meta.url);
const {
  IMAGE_KIND,
  recognisedImageKind,
  isRecognisedImage,
  isUnreadPicture,
} = require('../../src/image-kind.js');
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

const bmpWithHeader = (size) => {
  const buffer = Buffer.alloc(54);
  buffer.write('BM', 0, 'latin1');
  buffer.writeUInt32LE(size, 14);
  return buffer;
};
const bytesOf = (...numbers) => Buffer.from(numbers);
const UTF16LE = (text) => Buffer.from(text, 'utf16le');
const UTF16BE = (text) => Buffer.from(text, 'utf16le').swap16();
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>';
const JP2_BOX = bytesOf(0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a);
const JXL_BOX = bytesOf(0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a);

describe('isUnreadPicture: picture kinds the check does not read, by their bytes', () => {
  it.each([
    ['an ICO', bytesOf(0, 0, 1, 0, 1, 0, 16, 16)],
    ['a CUR', bytesOf(0, 0, 2, 0, 1, 0, 16, 16)],
    ['a BMP with a 40-byte header', bmpWithHeader(40)],
    ['a BMP with a 124-byte header', bmpWithHeader(124)],
    ['a BMP with a 12-byte header', bmpWithHeader(12)],
    ['a BigTIFF, little-endian', bytesOf(0x49, 0x49, 0x2b, 0x00, 8, 0, 0, 0)],
    ['a BigTIFF, big-endian', bytesOf(0x4d, 0x4d, 0x00, 0x2b, 0, 8, 0, 0)],
    ['a JPEG 2000 file', Buffer.concat([JP2_BOX, Buffer.alloc(8)])],
    ['a JPEG 2000 codestream', bytesOf(0xff, 0x4f, 0xff, 0x51, 0, 0)],
    ['a JPEG XL codestream', bytesOf(0xff, 0x0a, 0, 0)],
    ['a JPEG XL container', Buffer.concat([JXL_BOX, Buffer.alloc(8)])],
    ['an SVG', Buffer.from(SVG_TEXT)],
    ['an SVG with an XML declaration', Buffer.from(`<?xml version="1.0"?>${SVG_TEXT}`)],
    ['an SVG with a comment first', Buffer.from(`<!-- logo -->${SVG_TEXT}`)],
    [
      'an SVG with a DOCTYPE first',
      Buffer.from(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">${SVG_TEXT}`),
    ],
    ['an SVG with a prefix', Buffer.from('<s:svg xmlns:s="http://www.w3.org/2000/svg"></s:svg>')],
    ['an SVG after a long run of spaces', Buffer.from(`${' '.repeat(2 ** 24)}<svg></svg>`)],
    ['an SVG after two byte order marks', Buffer.from('\ufeff\ufeff<svg></svg>')],
    [
      'an SVG with a prefix in other letters',
      Buffer.from('<dé:svg xmlns:dé="http://www.w3.org/2000/svg"/>'),
    ],
    ['an SVG in upper case', Buffer.from('<SVG></SVG>')],
    ['an SVG after leading white space', Buffer.from(`\n  \t${SVG_TEXT}`)],
    ['an SVG in UTF-16 little-endian', UTF16LE(SVG_TEXT)],
    ['an SVG in UTF-16 big-endian', UTF16BE(SVG_TEXT)],
    ['an SVG with a UTF-8 BOM', Buffer.concat([bytesOf(0xef, 0xbb, 0xbf), Buffer.from(SVG_TEXT)])],
    ['an SVG with a UTF-16 LE BOM', Buffer.concat([bytesOf(0xff, 0xfe), UTF16LE(SVG_TEXT)])],
    ['an SVG with a UTF-16 BE BOM', Buffer.concat([bytesOf(0xfe, 0xff), UTF16BE(SVG_TEXT)])],
    [
      'an SVG after 80 bytes of white space',
      Buffer.concat([Buffer.alloc(80, 0x20), Buffer.from(SVG_TEXT)]),
    ],
    [
      'an HTML page holding an SVG',
      Buffer.from(`<!DOCTYPE html><html><body>${SVG_TEXT}</body></html>`),
    ],
  ])('is unread for %s', (_label, input) => {
    expect(isRecognisedImage(input)).toBe(false);
    expect(isUnreadPicture(input, 'upload.bin')).toBe(true);
  });

  it.each([
    ['favicon.ico', 'favicon.ico'],
    ['FAVICON.ICO', 'FAVICON.ICO'],
    ['logo.svg', 'logo.svg'],
    ['logo.svgz', 'logo.svgz'],
    ['scan.bmp', 'scan.bmp'],
    ['scan.dib', 'scan.dib'],
    ['photo.jxl', 'photo.jxl'],
    ['photo.jp2', 'photo.jp2'],
    ['photo.j2k', 'photo.j2k'],
    ['photo.jpx', 'photo.jpx'],
    ['photo.jpf', 'photo.jpf'],
    ['cursor.cur', 'cursor.cur'],
  ])('refuses unknown bytes named %s by the name alone', (_label, fileName) => {
    expect(isUnreadPicture(pdfLike(), fileName)).toBe(true);
  });

  it.each([
    ['a PDF', () => bytes.pdfBytes()],
    ['a zip', () => bytes.zipBytes()],
    ['plain text', () => bytes.textBytes()],
    ['text starting BM', () => Buffer.from('BMP is not a bitmap header here at all')],
    ['text holding the word svg but no tag', () => Buffer.from('a note about svg files')],
    ['XML with no svg tag', () => Buffer.from('<?xml version="1.0"?><root><item/></root>')],
    ['HTML with no svg tag', () => Buffer.from('<!DOCTYPE html><html><body>hi</body></html>')],
    ['a long run of spaces and no tag', () => Buffer.alloc(2 ** 24, ' ')],
    ['an empty buffer', () => Buffer.alloc(0)],
    ['undefined', () => undefined],
  ])('answers false for %s', (_label, build) => {
    expect(isUnreadPicture(build(), 'upload.bin')).toBe(false);
  });

  it('answers false for every input and name it is not asked about, and never throws', () => {
    expect(isUnreadPicture(undefined, undefined)).toBe(false);
    const unreadable = pdfLike();
    unreadable.subarray = () => {
      throw new Error('cannot be read');
    };
    expect(isUnreadPicture(unreadable, 'upload.bin')).toBe(true);
    expect(isUnreadPicture(null, 42)).toBe(false);
    expect(isUnreadPicture('<svg></svg>', 'x.txt')).toBe(false);
    expect(isUnreadPicture(Buffer.from('BM'), 'x.txt')).toBe(false);
  });
});

function pdfLike() {
  return Buffer.from('not-any-known-container-0123456789');
}

describe('stored picture bytes', () => {
  const { storedPictureBytes } = require('../../src/image-kind.js');

  // Complete files, so their ends are real: the fixtures above are cut short.
  let jpeg;
  let webp;
  beforeAll(async () => {
    const source = {
      create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 10, b: 10 } },
    };
    jpeg = await sharp(source).jpeg().toBuffer();
    webp = await sharp(source).webp().toBuffer();
  });

  // An EXIF APP1 segment carrying a payload, and a comment, after SOI.
  function withMetadata(picture) {
    const exifBody = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(200, 0x41)]);
    const app1 = Buffer.concat([
      Buffer.from([0xff, 0xe1]),
      Buffer.from([0, exifBody.length + 2]),
      exifBody,
    ]);
    const com = Buffer.from([0xff, 0xfe, 0, 6, 0x68, 0x69, 0x21, 0x21]);
    return Buffer.concat([picture.subarray(0, 2), app1, com, picture.subarray(2)]);
  }

  it('strips JPEG metadata and keeps the picture decodable', async () => {
    const dirty = withMetadata(jpeg);
    const { bytes, refused } = storedPictureBytes(dirty);
    expect(refused).toBeUndefined();
    expect(bytes.length).toBeLessThan(dirty.length);
    expect(bytes.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
    expect(bytes.includes(Buffer.from([0xff, 0xfe]))).toBe(false);
    expect((await sharp(bytes).metadata()).format).toBe('jpeg');
  });

  it('keeps the orientation of a picture with EXIF orientation', async () => {
    const oriented = await sharp(jpeg).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const { bytes } = storedPictureBytes(oriented);
    const meta = await sharp(bytes).metadata();
    expect(meta.orientation).toBe(6);
    // Only the orientation is kept: the EXIF block is the 26-byte minimum.
    expect(meta.exif.length).toBeLessThan(64);
  });

  it('strips PNG text chunks and keeps the picture', async () => {
    const { bytes } = storedPictureBytes(pngBytes('stored'));
    expect(bytes.includes(Buffer.from('tEXt'))).toBe(false);
    expect((await sharp(bytes).metadata()).format).toBe('png');
  });

  it('keeps GIF and WebP pictures decodable as sent', async () => {
    const gif = storedPictureBytes(GIF_BYTES);
    expect(gif.refused).toBeUndefined();
    expect((await sharp(gif.bytes).metadata()).format).toBe('gif');
    const web = storedPictureBytes(webp);
    expect(web.refused).toBeUndefined();
    expect((await sharp(web.bytes).metadata()).format).toBe('webp');
  });

  it('refuses bytes after the end of a JPEG, PNG, GIF or WebP', () => {
    const tail = Buffer.from('hidden-video-bytes');
    for (const picture of [jpeg, pngBytes('tail'), GIF_BYTES, webp]) {
      expect(storedPictureBytes(Buffer.concat([picture, tail])).refused).toBe(true);
    }
  });

  it('refuses a JPEG whose trailing bytes contain an end marker', () => {
    const tail = Buffer.from([0xff, 0xd9, 0x00]);
    expect(storedPictureBytes(Buffer.concat([jpeg, tail])).refused).toBe(true);
  });

  it('passes bytes that are not a picture through unchanged', () => {
    const text = Buffer.from('plain text, not a picture');
    expect(storedPictureBytes(text).bytes).toEqual(text);
  });

  it('keeps the orientation of a WebP picture and drops its other metadata', async () => {
    const oriented = await sharp(webp).withMetadata({ orientation: 6 }).webp().toBuffer();
    const { bytes: stored } = storedPictureBytes(oriented);
    expect((await sharp(stored).metadata()).orientation).toBe(6);
    expect(stored.includes(Buffer.from('XMP '))).toBe(false);
  });

  it('drops the other EXIF fields of a WebP picture, keeping only its orientation', async () => {
    const withExif = await sharp(webp)
      .withExif({ IFD0: { Copyright: 'stored-test' } })
      .webp()
      .toBuffer();
    const { bytes: stored } = storedPictureBytes(withExif);
    expect(stored.includes(Buffer.from('stored-test'))).toBe(false);
    expect((await sharp(stored).metadata()).format).toBe('webp');
  });

  it('walks a HEIF box with a 64-bit size, and a last box that runs to the end of the file', () => {
    const head = bytes.isoFileBytes({ first: 'heic' });
    const large = Buffer.alloc(24);
    large.writeUInt32BE(1, 0);
    large.write('free', 4, 'latin1');
    large.writeBigUInt64BE(24n, 8);
    const withLarge = Buffer.concat([head, large]);
    expect(storedPictureBytes(withLarge).bytes).toEqual(withLarge);

    const toEnd = Buffer.alloc(16);
    toEnd.writeUInt32BE(0, 0);
    toEnd.write('mdat', 4, 'latin1');
    const withToEnd = Buffer.concat([head, toEnd]);
    expect(storedPictureBytes(withToEnd).refused).toBeUndefined();
    expect(storedPictureBytes(withToEnd).bytes).toEqual(withToEnd);
  });

  // A 1x1 GIF with the blocks given. Each block is written as its own bytes.
  function gifWith(...blocks) {
    const screen = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]);
    const image = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]);
    return Buffer.concat([screen, ...blocks, image, Buffer.from([0x3b])]);
  }
  const loop = Buffer.concat([
    Buffer.from([0x21, 0xff, 11]),
    Buffer.from('NETSCAPE2.0', 'latin1'),
    Buffer.from([3, 1, 0, 0, 0]),
  ]);
  const unknownApplication = Buffer.concat([
    Buffer.from([0x21, 0xff, 11]),
    Buffer.from('XMP DataXMP', 'latin1'),
    Buffer.from([2, 0x41, 0x42, 0]),
  ]);
  const comment = Buffer.from([0x21, 0xfe, 3, 0x61, 0x62, 0x63, 0]);
  const graphicControl = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);

  it('keeps a GIF loop count and graphics control, and drops comments and other applications', () => {
    const gif = gifWith(loop, unknownApplication, comment, graphicControl);
    const { bytes: stored, refused } = storedPictureBytes(gif);
    expect(refused).toBeUndefined();
    expect(stored.includes(Buffer.from('NETSCAPE2.0'))).toBe(true);
    expect(stored.includes(Buffer.from('XMP DataXMP'))).toBe(false);
    expect(stored.includes(Buffer.from('abc'))).toBe(false);
    expect(stored.length).toBe(gif.length - unknownApplication.length - comment.length);
  });

  it('refuses bytes after the trailer of a GIF', () => {
    const gif = Buffer.concat([gifWith(loop), Buffer.from('hidden-after-trailer')]);
    expect(storedPictureBytes(gif).refused).toBe(true);
  });

  it('passes a GIF with a block it cannot walk through unchanged', () => {
    const broken = gifWith(Buffer.from([0x99, 0x00]));
    expect(storedPictureBytes(broken).bytes).toEqual(broken);
  });
});
