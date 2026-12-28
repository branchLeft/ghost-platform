'use strict';

// Whether bytes are a raster picture of a kind the existing image check can
// decode. The kinds are the ones the check's decoder accepts (RASTER_FORMATS
// in pdq.js: jpeg, png, webp, gif, tiff and heif), recognised by their own
// leading bytes. image-kind.md says which kinds and why.
//
// Decided from the bytes alone: a file name, a path or a declared type is
// never an input. Bytes that carry one of these signatures but that the
// decoder then cannot read are still an image here; they keep the check's
// path, and the check says they have no hash.

// The gateway keeps a byte-identical copy of this file beside media-kind.cjs,
// where an extensionless require finds nothing, so the sibling is named by the
// extension it has here. Node never tries .cjs for a bare name.
const path = require('node:path');
const fs = require('node:fs');

const MEDIA_KIND_FILE = ['./media-kind.js', './media-kind.cjs'].find((name) =>
  fs.existsSync(path.join(__dirname, name))
);
const { namesPictureBrand } = require(MEDIA_KIND_FILE);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const TIFF_LITTLE_ENDIAN = Buffer.from([0x49, 0x49, 0x2a, 0x00]);
const TIFF_BIG_ENDIAN = Buffer.from([0x4d, 0x4d, 0x00, 0x2a]);

const IMAGE_KIND = Object.freeze({
  JPEG: 'jpeg',
  PNG: 'png',
  GIF: 'gif',
  WEBP: 'webp',
  TIFF: 'tiff',
  HEIF: 'heif',
});

function asBuffer(input) {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function startsWith(buffer, expected) {
  return buffer.length >= expected.length && buffer.subarray(0, expected.length).equals(expected);
}

function latin1At(buffer, offset, length) {
  return buffer.length >= offset + length
    ? buffer.toString('latin1', offset, offset + length)
    : null;
}

// The kind of image these bytes are, or null when they are not one of the
// kinds above. Nothing throws on an empty, short or truncated buffer.
function recognisedImageKind(input) {
  const buffer = asBuffer(input);
  if (buffer === null) {
    return null;
  }
  if (startsWith(buffer, JPEG_SIGNATURE)) {
    return IMAGE_KIND.JPEG;
  }
  if (startsWith(buffer, PNG_SIGNATURE)) {
    return IMAGE_KIND.PNG;
  }
  const head = latin1At(buffer, 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') {
    return IMAGE_KIND.GIF;
  }
  if (latin1At(buffer, 0, 4) === 'RIFF' && latin1At(buffer, 8, 4) === 'WEBP') {
    return IMAGE_KIND.WEBP;
  }
  if (startsWith(buffer, TIFF_LITTLE_ENDIAN) || startsWith(buffer, TIFF_BIG_ENDIAN)) {
    return IMAGE_KIND.TIFF;
  }
  if (namesPictureBrand(buffer)) {
    return IMAGE_KIND.HEIF;
  }
  return null;
}

function isRecognisedImage(input) {
  return recognisedImageKind(input) !== null;
}

// Picture kinds the check does not read, matched by their first bytes.
const startsWithAny = (...signatures) => {
  const expected = signatures.map((bytes) => Buffer.from(bytes));
  return (buffer) => expected.some((bytes) => startsWith(buffer, bytes));
};

function isBmp(buffer) {
  return (
    startsWith(buffer, Buffer.from('BM', 'latin1')) &&
    buffer.length >= 18 &&
    BMP_HEADER_SIZES.has(buffer.readUInt32LE(14))
  );
}

const BMP_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const SVG_TAG = /<(?:[^\s<>/:]+:)?svg[\s/>]/i;
const SVG_LEADING = /^[\xef\xbb\xbf\xff\xfe \t\r\n\f\v]*/;

// The SVG text of these bytes, or null when they do not start as markup. The
// first 64 bytes decide that unless they hold only white space, BOM or NUL.
function svgText(buffer) {
  const head = buffer
    .subarray(0, 64)
    .toString('latin1')
    .replace(/\0/g, '')
    .replace(SVG_LEADING, '');
  if (head.length > 0 && !head.startsWith('<')) {
    return null;
  }
  const text = buffer.toString('latin1').replace(/\0/g, '').replace(SVG_LEADING, '');
  return text.startsWith('<') ? text : null;
}

function isSvg(buffer) {
  const text = svgText(buffer);
  return text !== null && SVG_TAG.test(text);
}

const UNREAD_KINDS = Object.freeze([
  { name: 'ico', match: startsWithAny([0x00, 0x00, 0x01, 0x00], [0x00, 0x00, 0x02, 0x00]) },
  { name: 'bmp', match: isBmp },
  { name: 'bigtiff', match: startsWithAny([0x49, 0x49, 0x2b, 0x00], [0x4d, 0x4d, 0x00, 0x2b]) },
  {
    name: 'jpeg2000',
    match: startsWithAny(
      [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a],
      [0xff, 0x4f, 0xff, 0x51]
    ),
  },
  {
    name: 'jpegxl',
    match: startsWithAny(
      [0xff, 0x0a],
      [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]
    ),
  },
  { name: 'svg', match: isSvg },
]);

// A name ending in one of these extensions is refused too: it only adds refusals.
const UNREAD_NAME = /\.(?:svgz?|ico|cur|bmp|dib|jxl|jp2|j2k|jpx|jpf)$/i;

// Whether a file is a picture of a kind the check does not read. Called only
// for bytes isRecognisedImage has already refused. Never throws: a file it
// cannot finish reading counts as one.
function isUnreadPicture(input, fileName) {
  try {
    if (typeof fileName === 'string' && UNREAD_NAME.test(fileName)) {
      return true;
    }
    const buffer = asBuffer(input);
    return buffer !== null && UNREAD_KINDS.some((kind) => kind.match(buffer));
  } catch {
    return true;
  }
}

module.exports = { IMAGE_KIND, recognisedImageKind, isRecognisedImage, isUnreadPicture };
