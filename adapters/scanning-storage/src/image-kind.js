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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const TIFF_LITTLE_ENDIAN = Buffer.from([0x49, 0x49, 0x2a, 0x00]);
const TIFF_BIG_ENDIAN = Buffer.from([0x4d, 0x4d, 0x00, 0x2a]);
const ISO_BOX_HEADER_BYTES = 8;

// Still-picture brands (and the AVIF sequence brand) of HEIF-family images.
// Not the HEVC sequence or multi-view brands, which are video-like and are
// refused with everything else that is not a picture.
const HEIF_IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1']);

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
  if (
    latin1At(buffer, 4, 4) === 'ftyp' &&
    HEIF_IMAGE_BRANDS.has(latin1At(buffer, ISO_BOX_HEADER_BYTES, 4))
  ) {
    return IMAGE_KIND.HEIF;
  }
  return null;
}

function isRecognisedImage(input) {
  return recognisedImageKind(input) !== null;
}

module.exports = { IMAGE_KIND, HEIF_IMAGE_BRANDS, recognisedImageKind, isRecognisedImage };
