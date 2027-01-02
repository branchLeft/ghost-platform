// Small, real, valid images for tests that upload a picture. Built in code at
// run time with node:zlib, so no image file is committed or downloaded.
//
// The image gate (src/image-kind.js) reads the leading bytes of an upload, so a
// test that means "a picture" needs bytes that are one. pngBytes(label) gives a
// valid PNG whose pixels are fixed by the label, so two labels give two
// different files with the same picture kind. It carries no text chunk: the
// stored bytes of a picture have their metadata removed, and a label kept in a
// text chunk would make the stored file differ from the one sent.
// JPEG, GIF and WebP fixtures are the minimal files the decoder reads;
// image-kind.test.mjs proves each one decodes.
import zlib from 'node:zlib';

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

// A valid PNG, side by side pixels, colour taken from the label.
export function pngBytes(label = 'image', side = 8) {
  const seed = [...Buffer.from(label, 'latin1')].reduce((sum, byte) => (sum * 31 + byte) >>> 0, 7);
  const rows = [];
  for (let y = 0; y < side; y += 1) {
    const row = Buffer.alloc(1 + side * 3);
    row[0] = 0;
    for (let x = 0; x < side; x += 1) {
      const at = 1 + x * 3;
      row[at] = (seed + x * 17) & 0xff;
      row[at + 1] = (seed + y * 29) & 0xff;
      row[at + 2] = (seed + x * y * 3) & 0xff;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Minimal real files for the other kinds the image check decodes.
export const JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA//9k=',
  'base64'
);
// The base64 above ends with the end-of-image marker (FF D9): a JPEG whose
// structure does not reach its end is refused, so the fixture must reach it.
export const GIF_BYTES = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);
export const WEBP_BYTES = Buffer.from(
  // A 16x16 WebP written by sharp: its RIFF size matches its length, so no bytes follow its end.
  'UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoQABAAAUAmJaACdLoB+AH4AAPIAP7tTd/9QWCsy/ew/+jBcBwPeEAA',
  'base64'
);
