import { deflateSync, crc32 } from 'node:zlib';

/**
 * A small picture the reader makes for itself at start, so /healthz can say the
 * decoder works: a 64 by 64 colour gradient, as a PNG, built here without any
 * image library. The reader's self-test reads it through the same child that reads
 * a file, so a reader whose child cannot load its decoder is never healthy.
 */

const SIDE = 64;

export function samplePicture(): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < SIDE; y += 1) {
    const row = Buffer.alloc(1 + SIDE * 3);
    row[0] = 0; // filter: none
    for (let x = 0; x < SIDE; x += 1) {
      row[1 + x * 3] = x * 4;
      row[2 + x * 3] = y * 4;
      row[3 + x * 3] = (x + y) * 2;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIDE, 0);
  header.writeUInt32BE(SIDE, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}
