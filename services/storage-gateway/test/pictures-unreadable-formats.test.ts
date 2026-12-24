import { describe, expect, it } from 'vitest';
import { admitPicture } from '../src/pictures/admit-picture.js';
import { memorySource } from '../src/pictures/source.js';

// Pictures a browser or a phone could show that the gateway cannot open are refused by their bytes,
// whatever their name (review Medium 7).

const claim = { key: 'photos/a.bin', contentType: 'application/octet-stream' };

function ftyp(major: string, compatible: string[]): Buffer {
  const brands = [major, '\0\0\0\0', ...compatible].map((b) =>
    Buffer.from(b.padEnd(4, '\0'), 'latin1')
  );
  const body = Buffer.concat([Buffer.from('ftyp', 'latin1'), ...brands]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length, 0);
  return Buffer.concat([size, body, Buffer.alloc(64)]);
}

const cases: [string, Buffer][] = [
  ['JPEG XL codestream', Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.alloc(64)])],
  [
    'JPEG XL container',
    Buffer.concat([
      Buffer.from([0, 0, 0, 0x0c]),
      Buffer.from('JXL ', 'latin1'),
      Buffer.from([0x0d, 0x0a, 0x87, 0x0a]),
      Buffer.alloc(64),
    ]),
  ],
  [
    'JPEG 2000 file',
    Buffer.concat([
      Buffer.from([0, 0, 0, 0x0c]),
      Buffer.from('jP  ', 'latin1'),
      Buffer.from([0x0d, 0x0a, 0x87, 0x0a]),
      Buffer.alloc(64),
    ]),
  ],
  [
    'JPEG 2000 codestream',
    Buffer.concat([Buffer.from([0xff, 0x4f, 0xff, 0x51]), Buffer.alloc(64)]),
  ],
  [
    'BigTIFF, little-endian',
    Buffer.concat([
      Buffer.from([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]),
      Buffer.alloc(64),
    ]),
  ],
  [
    'BigTIFF, big-endian',
    Buffer.concat([Buffer.from([0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08]), Buffer.alloc(64)]),
  ],
  ['AVIF with the miaf brand', ftyp('miaf', ['avif'])],
  ['AVIF sequence brand avis', ftyp('avis', [])],
];

describe('a picture the gateway cannot open is refused by its bytes', () => {
  it.each(cases)('refuses %s under a binary name', async (_name, data) => {
    expect(await admitPicture(memorySource(data), claim)).toBe(false);
  });
});
