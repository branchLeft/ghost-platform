import { crc32 } from 'node:zlib';
import type { ByteSource } from './source.js';

/**
 * Whether a raster picture's own structure is whole, and where it ends. Every
 * segment, chunk or block it names is present and inside the body, the
 * checksums where the format has them agree, and the picture ends where the
 * format says it ends. A truncated or corrupt picture fails here. This reads the
 * structure only; it does not decode pixels, so a picture that is whole but holds
 * damaged pixel data still passes. Pixel decoding belongs to the picture reader
 * (src/reader), which walks every picture in a file with `pictureEnd`.
 */

const SCAN_CHUNK_BYTES = 64 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type RasterKind = 'jpeg' | 'png' | 'gif' | 'webp';

/**
 * The offset, from the start of the source, just past the picture's last byte, or
 * undefined when the picture is not whole. Bytes after that offset belong to
 * whatever follows the picture, not to it.
 */
export async function pictureEnd(
  kind: RasterKind,
  source: ByteSource
): Promise<number | undefined> {
  switch (kind) {
    case 'jpeg':
      return jpegEnd(source);
    case 'png':
      return pngEnd(source);
    case 'gif':
      return gifEnd(source);
    case 'webp':
      return webpEnd(source);
  }
}

/**
 * Whether the body is one whole picture. A WebP body is its RIFF size and no more,
 * so bytes after it make it unreadable here; the other kinds may be followed by
 * anything.
 */
export async function isReadableRaster(kind: RasterKind, source: ByteSource): Promise<boolean> {
  const end = await pictureEnd(kind, source);
  if (end === undefined) return false;
  return kind !== 'webp' || end === source.size;
}

function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

async function jpegEnd(source: ByteSource): Promise<number | undefined> {
  let pos = 2; // past the start-of-image marker
  let sawFrame = false;
  let sawScan = false;
  for (;;) {
    const head = await source.read(pos, 2);
    if (head.length < 2 || head.readUInt8(0) !== 0xff) return undefined;
    const marker = head.readUInt8(1);
    if (marker === 0xff) {
      pos += 1; // a fill byte before a marker
      continue;
    }
    pos += 2;
    if (marker === 0xd9) return sawScan ? pos : undefined; // end of image
    if (marker === 0x00) return undefined;
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const lengthBytes = await source.read(pos, 2);
    if (lengthBytes.length < 2) return undefined;
    const length = lengthBytes.readUInt16BE(0);
    if (length < 2 || pos + length > source.size) return undefined;
    if (isStartOfFrame(marker)) sawFrame = true;
    pos += length;
    if (marker === 0xda) {
      // Start of scan: entropy-coded data runs to the next real marker.
      if (!sawFrame) return undefined;
      sawScan = true;
      const next = await findScanEnd(source, pos);
      if (next === undefined) return undefined;
      pos = next;
    }
  }
}

/** The offset of the marker that ends the entropy-coded data from `from`, or undefined at the end of the body. */
async function findScanEnd(source: ByteSource, from: number): Promise<number | undefined> {
  let pos = from;
  while (pos < source.size) {
    const buf = await source.read(pos, SCAN_CHUNK_BYTES + 1);
    if (buf.length === 0) return undefined;
    for (let i = 0; i + 1 < buf.length; i++) {
      if (buf.readUInt8(i) !== 0xff) continue;
      const next = buf.readUInt8(i + 1);
      // 0x00 is a stuffed byte, 0xFF a fill byte, D0-D7 a restart marker: none ends the scan.
      if (next === 0x00 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) continue;
      return pos + i;
    }
    pos += SCAN_CHUNK_BYTES;
  }
  return undefined;
}

/** The CRC-32 of a PNG chunk's type and data, read in windows. -1 when the data is cut short. */
async function pngChunkCrc(
  source: ByteSource,
  type: Buffer,
  dataStart: number,
  length: number
): Promise<number> {
  let crc = crc32(type);
  for (let pos = dataStart; pos < dataStart + length; pos += SCAN_CHUNK_BYTES) {
    const want = Math.min(SCAN_CHUNK_BYTES, dataStart + length - pos);
    const part = await source.read(pos, want);
    if (part.length !== want) return -1;
    crc = crc32(part, crc);
  }
  return crc;
}

async function pngEnd(source: ByteSource): Promise<number | undefined> {
  const signature = await source.read(0, PNG_SIGNATURE.length);
  if (!signature.equals(PNG_SIGNATURE)) return undefined;
  let pos = PNG_SIGNATURE.length;
  let index = 0;
  let sawData = false;
  for (;;) {
    const head = await source.read(pos, 8);
    if (head.length < 8) return undefined;
    const length = head.readUInt32BE(0);
    const type = head.subarray(4, 8);
    if (!/^[A-Za-z]{4}$/.test(type.toString('latin1'))) return undefined;
    const name = type.toString('latin1');
    if (index === 0 && (name !== 'IHDR' || length !== 13)) return undefined;
    if (index > 0 && name === 'IHDR') return undefined;
    // Animated PNG is refused: the picture reader does not decode its frames.
    if (name === 'acTL') return undefined;
    const dataStart = pos + 8;
    const end = dataStart + length;
    if (end + 4 > source.size) return undefined;
    const stored = await source.read(end, 4);
    if (stored.length < 4) return undefined;
    if ((await pngChunkCrc(source, type, dataStart, length)) !== stored.readUInt32BE(0))
      return undefined;
    if (name === 'IDAT') sawData = true;
    if (name === 'IEND') return sawData && length === 0 ? end + 4 : undefined;
    pos = end + 4;
    index += 1;
  }
}

/** Bytes a GIF colour table takes, from the packed flags that name its size. */
function gifTableBytes(flags: number): number {
  return 3 * 2 ** ((flags & 0x07) + 1);
}

/** The offset past a run of GIF data sub-blocks that starts at `from`, or undefined when it runs past the body. */
async function skipGifSubBlocks(source: ByteSource, from: number): Promise<number | undefined> {
  let pos = from;
  for (;;) {
    const size = await source.read(pos, 1);
    if (size.length !== 1) return undefined;
    const count = size.readUInt8(0);
    pos += 1;
    if (count === 0) return pos;
    pos += count;
    if (pos > source.size) return undefined;
  }
}

async function gifEnd(source: ByteSource): Promise<number | undefined> {
  const screen = await source.read(0, 13);
  if (screen.length < 13) return undefined;
  const signature = screen.toString('latin1', 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return undefined;
  let pos = 13;
  const screenFlags = screen.readUInt8(10);
  if ((screenFlags & 0x80) !== 0) pos += gifTableBytes(screenFlags);
  let sawImage = false;
  for (;;) {
    const block = await source.read(pos, 1);
    if (block.length !== 1) return undefined;
    const introducer = block.readUInt8(0);
    if (introducer === 0x3b) return sawImage ? pos + 1 : undefined; // trailer
    if (introducer === 0x21) {
      // Extension: a label byte, then its sub-blocks.
      const next = await skipGifSubBlocks(source, pos + 2);
      if (next === undefined) return undefined;
      pos = next;
      continue;
    }
    if (introducer === 0x2c) {
      // Image: a descriptor, an optional colour table, a code size, then data.
      const descriptor = await source.read(pos, 10);
      if (descriptor.length < 10) return undefined;
      const flags = descriptor.readUInt8(9);
      pos += 10;
      if ((flags & 0x80) !== 0) pos += gifTableBytes(flags);
      pos += 1;
      const next = await skipGifSubBlocks(source, pos);
      if (next === undefined) return undefined;
      pos = next;
      sawImage = true;
      continue;
    }
    return undefined;
  }
}

async function webpEnd(source: ByteSource): Promise<number | undefined> {
  const head = await source.read(0, 12);
  if (head.length < 12) return undefined;
  if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') {
    return undefined;
  }
  // The RIFF size counts everything after its own eight bytes: the picture ends there.
  const end = head.readUInt32LE(4) + 8;
  if (end > source.size) return undefined;
  let pos = 12;
  let sawImage = false;
  while (pos < end) {
    const chunk = await source.read(pos, 8);
    if (chunk.length < 8) return undefined;
    const name = chunk.toString('latin1', 0, 4);
    const length = chunk.readUInt32LE(4);
    const padded = length + (length % 2);
    if (pos + 8 + padded > end) return undefined;
    if (name === 'VP8 ' || name === 'VP8L' || name === 'ANMF') sawImage = true;
    pos += 8 + padded;
  }
  return sawImage && pos === end ? end : undefined;
}
