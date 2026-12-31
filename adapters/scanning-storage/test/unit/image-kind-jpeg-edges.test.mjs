import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// JPEG edge cases the walker reaches only on bytes a real encoder does not
// emit: an APP14 block of the right length that is not an Adobe block, an
// APP2 block that names no ICC profile, and a file cut off straight after SOI.
// Each one must fail closed: the picture is refused, never passed through.

const require = createRequire(import.meta.url);
const { storedPictureBytes } = require('../../src/image-kind.js');

const segment = (marker, data) => {
  const h = Buffer.from([0xff, marker, 0, 0]);
  h.writeUInt16BE(2 + data.length, 2);
  return Buffer.concat([h, data]);
};

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

describe('JPEG edge segments that must fail closed', () => {
  it('refuses an APP14 block of 12 bytes that does not say Adobe', () => {
    const notAdobe = Buffer.from('Xdobe\0\x64\0\0\0\0\x01', 'latin1');
    expect(notAdobe.length).toBe(12);
    const j = Buffer.concat([SOI, segment(0xee, notAdobe), EOI]);
    expect(storedPictureBytes(j)).toEqual({ refused: true });
  });

  it('drops an APP2 block of at least 12 bytes that names no ICC profile', () => {
    const notIcc = Buffer.from('NOT_ICC_DATA_HERE', 'latin1');
    expect(notIcc.length).toBeGreaterThanOrEqual(12);
    const j = Buffer.concat([SOI, segment(0xe2, notIcc), EOI]);
    const r = storedPictureBytes(j);
    expect(r.refused).toBeUndefined();
    expect(r.bytes.includes(notIcc)).toBe(false);
  });

  it('refuses a JPEG cut off straight after its start marker', () => {
    expect(storedPictureBytes(Buffer.from([0xff, 0xd8, 0xff]))).toEqual({ refused: true });
  });
});
