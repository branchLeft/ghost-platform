import { pictureEnd, type RasterKind } from '../pictures/readable.js';
import { memorySource } from '../pictures/source.js';
import { recognisedImageKind } from '../pictures/shared/index.js';
import type { Print } from '../pictures/prints.js';

/**
 * Every picture in one file, not only the first. A file may hold a picture
 * followed by another (a JPEG then a JPEG, a PNG then a JPEG), a phone photo's
 * second picture that its MPF index lists, or the frames of one animation. Each
 * one is fingerprinted, and a picture the reader cannot read is the file's refusal.
 *
 * Bytes after the last picture that do not begin like a picture are not part of
 * any picture (a video after a still, padding) and are left alone. Bytes that do
 * begin like one are a picture: if they cannot be read, the whole file is refused.
 */

/** Most pictures one file may hold. Above it the file is refused, never cut. */
export const MAX_PICTURES_PER_FILE = 300;

/** The raster kinds the reader fingerprints. Other kinds it recognises are refused in a file. */
const READABLE_KINDS: ReadonlySet<string> = new Set(['jpeg', 'png', 'gif', 'webp']);
const HEAD_BYTES = 16;
const MPF_SIGNATURE = 'MPF\0';
const APP2 = 0xe2;
const SOS = 0xda;
const EOI = 0xd9;
const MP_ENTRY_TAG = 0xb002;
const MP_ENTRY_BYTES = 16;

/** One picture's answer: its prints, or the reason it has none. */
export type PictureAnswer =
  | { readonly ok: true; readonly prints: readonly Print[] }
  | { readonly ok: false; readonly reason: string };

/** The file's answer: every print in file order, or the one reason the file is refused. */
export type FileAnswer =
  | { readonly ok: true; readonly prints: readonly Print[] }
  | { readonly ok: false; readonly reason: 'not-an-image' | 'unreadable' | 'too-many' };

/**
 * Walks the file's pictures and fingerprints each through `one`. Pictures are
 * found from the start of the file, from the end of each picture, and from the
 * offsets an MPF index lists. A picture is never read twice.
 */
export async function fingerprintEveryPicture(
  bytes: Buffer,
  one: (picture: Buffer) => Promise<PictureAnswer>
): Promise<FileAnswer> {
  const starts: number[] = [0];
  const seen = new Set<number>([0]);
  const found = new Map<number, readonly Print[]>();
  let total = 0;

  for (let next = starts.shift(); next !== undefined; next = starts.shift()) {
    const kind = recognisedImageKind(bytes.subarray(next, next + HEAD_BYTES));
    if (kind === null) return { ok: false, reason: next === 0 ? 'not-an-image' : 'unreadable' };
    if (!READABLE_KINDS.has(kind)) return { ok: false, reason: 'unreadable' };
    const rest = memorySource(bytes.subarray(next));
    const length = await pictureEnd(kind as RasterKind, rest);
    if (length === undefined) return { ok: false, reason: 'unreadable' };

    const picture = bytes.subarray(next, next + length);
    const answer = await one(picture);
    if (!answer.ok)
      return { ok: false, reason: answer.reason === 'too-many-frames' ? 'too-many' : 'unreadable' };
    found.set(next, answer.prints);
    total += answer.prints.length;
    if (total > MAX_PICTURES_PER_FILE) return { ok: false, reason: 'too-many' };

    // A picture that begins right after this one is a picture of the file.
    const after = next + length;
    if (
      after < bytes.length &&
      recognisedImageKind(bytes.subarray(after, after + HEAD_BYTES)) !== null
    ) {
      enqueue(after);
    }
    // A picture the MPF index lists must be readable: a listed offset that is not one is refused.
    if (kind === 'jpeg') {
      for (const offset of mpfListedOffsets(picture)) enqueue(next + offset);
    }
  }

  const prints: Print[] = [];
  for (const start of [...found.keys()].sort((a, b) => a - b))
    prints.push(...(found.get(start) ?? []));
  return { ok: true, prints };

  function enqueue(offset: number): void {
    if (offset >= bytes.length || seen.has(offset)) return;
    seen.add(offset);
    starts.push(offset);
  }
}

/**
 * The offsets, from the start of a JPEG, of the pictures its MPF index lists
 * after the first. An index that does not parse lists nothing; the pictures
 * behind the JPEG are still found by walking the file.
 */
export function mpfListedOffsets(picture: Buffer): number[] {
  let pos = 2; // past the start-of-image marker
  while (pos + 4 <= picture.length && picture[pos] === 0xff) {
    const marker = picture[pos + 1] ?? 0;
    if (marker === 0xff) {
      pos += 1;
      continue;
    }
    if (marker === SOS || marker === EOI) return [];
    const length = picture.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > picture.length) return [];
    const body = pos + 4;
    if (marker === APP2 && picture.toString('latin1', body, body + 4) === MPF_SIGNATURE) {
      return parseMpIndex(picture, body + 4, pos + 2 + length);
    }
    pos += 2 + length;
  }
  return [];
}

/** The MP entries of an MPF index whose TIFF header is at `base`, as offsets from the picture start. */
function parseMpIndex(picture: Buffer, base: number, end: number): number[] {
  if (end - base < 8) return [];
  const order = picture.toString('latin1', base, base + 2);
  if (order !== 'II' && order !== 'MM') return [];
  const u16 = (at: number): number =>
    order === 'II' ? picture.readUInt16LE(at) : picture.readUInt16BE(at);
  const u32 = (at: number): number =>
    order === 'II' ? picture.readUInt32LE(at) : picture.readUInt32BE(at);
  const ifd = base + u32(base + 4);
  if (ifd + 2 > end) return [];
  const entries = u16(ifd);
  for (let i = 0; i < entries; i += 1) {
    const at = ifd + 2 + i * 12;
    if (at + 12 > end) return [];
    if (u16(at) !== MP_ENTRY_TAG) continue;
    const count = u32(at + 4);
    const data = base + u32(at + 8);
    if (data + count > end || count % MP_ENTRY_BYTES !== 0) return [];
    const offsets: number[] = [];
    for (let k = 1; k < count / MP_ENTRY_BYTES; k += 1) {
      const offset = u32(data + k * MP_ENTRY_BYTES + 8);
      // An offset is from the TIFF header; zero names the first picture, which is already walked.
      if (offset > 0) offsets.push(base + offset);
    }
    return offsets;
  }
  return [];
}
