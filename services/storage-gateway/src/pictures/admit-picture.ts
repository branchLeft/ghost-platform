import { createGunzip } from 'node:zlib';
import { recognisedImageKind, sniffImageContentType } from './shared/index.js';
import { isReadableRaster } from './readable.js';
import type { ByteSource } from './source.js';

/**
 * Decides, from the bytes, whether an upload may be stored when the picture
 * check is on. The kind comes from the bytes alone: the key's name and the
 * content type the client sent are read only to tell whether an upload claims
 * to be a picture, and a claim the bytes do not back is refused.
 */

export interface PictureClaim {
  /** The object key as sent. Only its extension is read. */
  readonly key: string;
  /** The Content-Type header as sent, or the empty string. Only its media type is read. */
  readonly contentType: string;
}

/** The first bytes every kind is decided from, read once. */
const HEAD_BYTES = 64 * 1024;
/** Enough to read an icon's directory (6 + 65,535 entries of 16 bytes). Read only for an icon candidate. */
const ICON_HEAD_BYTES = 1_100_000;
const ICON_MAGIC = [0x00, 0x00, 0x01, 0x00] as const;
const SCAN_CHUNK_BYTES = 64 * 1024;
/** Longer than any tag this scan looks for, so a tag cut by a window edge is still seen. */
const SCAN_OVERLAP_BYTES = 32;
/** How much of a compressed (svgz) upload is inflated to look for the root element. */
const INFLATE_LIMIT_BYTES = 1024 * 1024;

/** An SVG root element, with or without a namespace prefix, in one byte each. */
const SVG_TAG = /<(?:[a-z][\w.-]*:)?svg[\s/>]/i;
/** The same root element in UTF-16 (either byte order), matched as text rather than by a pattern. */
const NUL = String.fromCharCode(0);
const SVG_UTF16: readonly string[] = [`<${NUL}s${NUL}v${NUL}g`, `${NUL}<${NUL}s${NUL}v${NUL}g`];

function hasSvgTag(text: string): boolean {
  if (SVG_TAG.test(text)) return true;
  const lower = text.toLowerCase();
  return SVG_UTF16.some((pattern) => lower.includes(pattern));
}

const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'jpe',
  'png',
  'gif',
  'webp',
  'avif',
  'heic',
  'heif',
  'tif',
  'tiff',
  'bmp',
  'svg',
  'svgz',
  'ico',
  'cur',
]);

/** True when the file name or the media type says the upload is a picture. */
export function claimsPicture(claim: PictureClaim): boolean {
  const slash = claim.key.lastIndexOf('/');
  const dot = claim.key.lastIndexOf('.');
  const extension = dot > slash ? claim.key.slice(dot + 1).toLowerCase() : '';
  if (PICTURE_EXTENSIONS.has(extension)) return true;
  const mediaType = claim.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType.startsWith('image/');
}

/**
 * True when the upload may be stored. Refused: a picture of a kind the gateway
 * cannot read (TIFF, HEIF), an icon, a raster picture whose structure is not
 * whole, SVG in any form, and any upload that claims to be a picture while its
 * bytes are not one. Everything else passes unchanged.
 */
export async function admitPicture(source: ByteSource, claim: PictureClaim): Promise<boolean> {
  const head = await source.read(0, Math.min(source.size, HEAD_BYTES));
  const kind = recognisedImageKind(head);
  if (kind === 'jpeg' || kind === 'png' || kind === 'gif' || kind === 'webp') {
    return isReadableRaster(kind, source);
  }
  if (kind !== null) return false;
  if (isBitmap(head)) return false;
  if (await isIcon(source, head)) return false;
  if (await containsSvg(source, head)) return false;
  return !claimsPicture(claim);
}

/**
 * A Windows bitmap, by its bytes: 'BM' and a known BITMAPINFOHEADER size at
 * offset 14. A bitmap is refused under every name, as a kind the gateway does
 * not store, so it can never pass as a file of another kind.
 */
const BITMAP_HEADER_SIZES: ReadonlySet<number> = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
function isBitmap(head: Buffer): boolean {
  if (head.length < 18 || head.toString('latin1', 0, 2) !== 'BM') return false;
  return BITMAP_HEADER_SIZES.has(head.readUInt32LE(14));
}

async function isIcon(source: ByteSource, head: Buffer): Promise<boolean> {
  if (head.length < ICON_MAGIC.length) return false;
  if (!ICON_MAGIC.every((byte, i) => head.readUInt8(i) === byte)) return false;
  const wide = await source.read(0, Math.min(source.size, ICON_HEAD_BYTES));
  return sniffImageContentType(wide) === 'image/x-icon';
}

async function containsSvg(source: ByteSource, head: Buffer): Promise<boolean> {
  if (head.length >= 2 && head.readUInt8(0) === 0x1f && head.readUInt8(1) === 0x8b) {
    const inflated = await inflatePrefix(head, INFLATE_LIMIT_BYTES);
    return hasSvgTag(inflated.toString('latin1'));
  }
  for (let pos = 0; pos < source.size; pos += SCAN_CHUNK_BYTES) {
    const window = await source.read(pos, SCAN_CHUNK_BYTES + SCAN_OVERLAP_BYTES);
    if (window.length === 0) return false;
    if (hasSvgTag(window.toString('latin1'))) return true;
    if (window.length < SCAN_CHUNK_BYTES + SCAN_OVERLAP_BYTES) return false;
  }
  return false;
}

/**
 * The first `limit` bytes of what `bytes` inflates to, as gzip. Inflation stops
 * once that much is out, so a small compressed input cannot expand past it.
 * Bytes that are not valid gzip give what was inflated before the fault.
 */
function inflatePrefix(bytes: Buffer, limit: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    let total = 0;
    let settled = false;
    const gunzip = createGunzip();
    const finish = (): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      resolve(Buffer.concat(out).subarray(0, limit));
    };
    gunzip.on('data', (chunk: Buffer) => {
      out.push(chunk);
      total += chunk.length;
      if (total >= limit) finish();
    });
    gunzip.on('error', finish);
    gunzip.on('end', finish);
    gunzip.end(bytes);
  });
}
