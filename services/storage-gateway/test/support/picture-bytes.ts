import { crc32, deflateSync, gzipSync } from 'node:zlib';

// Picture bytes built in code, so no binary fixture is kept in the repository.
// Each is well formed at the level the gateway reads (the structure); none is
// decoded. A test that needs a file the gateway must refuse breaks one of these
// on purpose.

function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

export function png(): Buffer {
  const ihdr = Buffer.concat([be32(1), be32(1), Buffer.from([8, 0, 0, 0, 0])]);
  const idat = deflateSync(Buffer.from([0, 0]));
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    return Buffer.concat([be32(data.length), body, be32(crc32(body))]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function jpeg(): Buffer {
  const segment = (marker: number, data: Buffer): Buffer =>
    Buffer.concat([Buffer.from([0xff, marker, 0, data.length + 2]), data]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, Buffer.alloc(65)),
    segment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x00, 0x7f, 0xff, 0x00, 0x12]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function gifImageBlock(): Buffer {
  return Buffer.concat([
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]),
    Buffer.from([2, 2, 0x4c, 0x01, 0]),
  ]);
}

export function gif(frames = 1): Buffer {
  const parts: Buffer[] = [Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0, 0, 0])];
  for (let i = 0; i < frames; i++) {
    if (i > 0) parts.push(Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]));
    parts.push(gifImageBlock());
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function riffChunk(name: string, data: Buffer): Buffer {
  const pad = data.length % 2;
  const head = Buffer.alloc(8);
  head.write(name, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, pad ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

export function webp(): Buffer {
  return riff([riffChunk('VP8L', Buffer.from([0x2f, 0, 0, 0, 0]))]);
}

export function animatedWebp(): Buffer {
  return riff([
    riffChunk('VP8X', Buffer.from([0x12, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    riffChunk('ANIM', Buffer.alloc(6)),
    riffChunk('ANMF', Buffer.alloc(16)),
    riffChunk('ANMF', Buffer.alloc(16)),
  ]);
}

export const SVG_TEXT =
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';

export const svg = (): Buffer => Buffer.from(SVG_TEXT, 'utf8');
export const svgz = (): Buffer => gzipSync(Buffer.from(SVG_TEXT, 'utf8'));

export function ico(): Buffer {
  const header = Buffer.from([0, 0, 1, 0, 1, 0]);
  const entry = Buffer.from([1, 1, 0, 0, 1, 0, 32, 0, 40, 0, 0, 0, 22, 0, 0, 0]);
  return Buffer.concat([header, entry, Buffer.alloc(40)]);
}

export function mp4(): Buffer {
  const box = (type: string, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    return Buffer.concat([be32(body.length + 8), Buffer.from(type, 'latin1'), body]);
  };
  const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide', 'latin1'), Buffer.alloc(13));
  return Buffer.concat([
    box('ftyp', Buffer.from('isom', 'latin1'), be32(0), Buffer.from('isomavc1', 'latin1')),
    box('moov', box('trak', box('mdia', hdlr))),
  ]);
}

export const pdf = (): Buffer =>
  Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');

export const html = (): Buffer =>
  Buffer.from('<!doctype html><html><body><script>void 0</script></body></html>', 'utf8');

export const noise = (): Buffer => Buffer.from([0x00, 0x13, 0x37, 0x42, 0x99, 0x01, 0x02]);

/** The largest picture the check is asked about at the memory test, in bytes. */
export const SIXTY_FOUR_MIB = 64 * 1024 * 1024;
