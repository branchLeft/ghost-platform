// Deterministic pictures for the perceptual hash tests, built in code with the
// same decoder the adapter uses, so no image file is committed or downloaded.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sharp = require('sharp') as typeof import('sharp').default;

// A small seeded generator, so a picture is the same on every run and machine.
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// A picture of soft blobs of colour on a gradient: low-frequency structure a
// perceptual hash can hold on to, unlike flat colour or white noise. Two
// different seeds give two unrelated pictures.
export async function texturedPng(seed: number, side = 256): Promise<Buffer> {
  const next = seeded(seed);
  const blobs = Array.from({ length: 9 }, () => ({
    x: next() * side,
    y: next() * side,
    radius: side * (0.12 + next() * 0.25),
    colour: [next() * 255, next() * 255, next() * 255] as const,
  }));
  const pixels = Buffer.alloc(side * side * 3);
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const out = (y * side + x) * 3;
      const base = ((x + y) / (2 * side)) * 96;
      let r = base;
      let g = base;
      let b = base;
      for (const blob of blobs) {
        const distance = Math.hypot(x - blob.x, y - blob.y);
        const weight = Math.max(0, 1 - distance / blob.radius);
        r += weight * blob.colour[0];
        g += weight * blob.colour[1];
        b += weight * blob.colour[2];
      }
      pixels[out] = Math.min(255, r);
      pixels[out + 1] = Math.min(255, g);
      pixels[out + 2] = Math.min(255, b);
    }
  }
  return sharp(pixels, { raw: { width: side, height: side, channels: 3 } })
    .png()
    .toBuffer();
}

// The same picture as another size, and as another format: what a re-upload of
// a resized or recompressed copy looks like.
export async function resizedPng(picture: Buffer, side: number): Promise<Buffer> {
  return sharp(picture).resize(side, side, { fit: 'fill' }).png().toBuffer();
}

export async function asJpeg(picture: Buffer, quality = 80): Promise<Buffer> {
  return sharp(picture).jpeg({ quality }).toBuffer();
}

// A PNG with an animation control chunk (acTL) inserted straight after its
// header, which makes it an animated PNG. The pixels are the same picture.
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function withAnimationControl(png: Buffer): Buffer {
  const headerEnd = 8 + 25; // the signature, then the 25-byte IHDR chunk
  const control = Buffer.alloc(8);
  control.writeUInt32BE(2, 0); // two frames
  control.writeUInt32BE(0, 4); // loop forever
  return Buffer.concat([
    png.subarray(0, headerEnd),
    pngChunk('acTL', control),
    png.subarray(headerEnd),
  ]);
}

// Two pages of generated colour, one above the other, written as a multi-page
// picture in the named format. The pages are not the same picture.
export async function twoPagePicture(format: 'gif' | 'webp' | 'tiff'): Promise<Buffer> {
  const page = (colour: string) =>
    sharp({ create: { width: 64, height: 64, channels: 3, background: colour } })
      .raw()
      .toBuffer();
  const stacked = Buffer.concat([await page('#ff0000'), await page('#0000ff')]);
  return sharp(stacked, {
    // sharp reads the page height here, and ignores it beside `raw`.
    raw: { width: 64, height: 128, channels: 3, pageHeight: 64 },
  })
    .toFormat(format)
    .toBuffer();
}

// A still AVIF that the decoder reads, carrying one mark of an image sequence:
// the `avis` brand in place of its last compatible brand, or a `moov` box after
// everything else. Neither moves a byte the decoder reads.
export async function avifMarkedAsSequence(mark: 'avis' | 'moov'): Promise<Buffer> {
  const still = await sharp(await texturedPng(3))
    .avif()
    .toBuffer();
  if (mark === 'moov') {
    const box = Buffer.alloc(16);
    box.writeUInt32BE(box.length, 0);
    box.write('moov', 4, 'latin1');
    return Buffer.concat([still, box]);
  }
  const marked = Buffer.from(still);
  marked.write('avis', marked.readUInt32BE(0) - 4, 'latin1');
  return marked;
}
