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
 * any picture (a video after a still, padding) and are left alone. A later start
 * that begins a readable picture header (a kind the reader reads) is a picture of
 * the file: if it does not end in a fingerprint of its own (damaged, animated, too
 * large, whatever the reason), the whole file is refused. Never "not readable, so
 * ignore": a second picture must not be able to hide behind a broken one.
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
 * The JPEG markers that may follow FF D8 FF: APPn, DQT, DHT, SOF0-2, DRI, COM. Compressed data
 * can hold the three bytes by chance; a start followed by any other byte is no JPEG header.
 */
function isJpegMarker(marker: number): boolean {
  return (
    (marker >= 0xe0 && marker <= 0xef) ||
    marker === 0xdb ||
    marker === 0xc4 ||
    marker === 0xdd ||
    marker === 0xfe ||
    (marker >= 0xc0 && marker <= 0xc2)
  );
}

/**
 * Whether the JPEG signature at `offset` begins a JPEG header: marker segments, each with a known
 * marker and a sane length, up to the start of scan. A header cut short by the end of the file is
 * still a picture (a damaged one, to be refused); bytes that merely hold FF D8 FF then fail the chain.
 */
function jpegHeaderIsPicture(bytes: Buffer, offset: number): boolean {
  const MAX_SEGMENTS = 64;
  let pos = offset + 2;
  let segments = 0;
  for (;;) {
    if (pos + 2 > bytes.length) return true; // the file ends inside the header
    if (bytes[pos] !== 0xff) return false;
    const marker = bytes[pos + 1] ?? 0;
    if (marker === 0xff) {
      pos += 1;
      continue;
    }
    if (marker === SOS) return segments >= 1;
    if (!isJpegMarker(marker)) return false;
    if (pos + 4 > bytes.length) return true; // cut short inside the segment's length
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2) return false;
    pos += 2 + length;
    segments += 1;
    if (segments >= MAX_SEGMENTS) return true;
  }
}

/**
 * The readable kind of a picture header that begins at `offset`, or undefined when the bytes
 * there are no readable header (none of the kinds the reader reads, or a JPEG signature whose
 * marker chain is not a JPEG's).
 */
function readableHeaderKind(bytes: Buffer, offset: number): string | undefined {
  const kind = recognisedImageKind(bytes.subarray(offset, offset + HEAD_BYTES));
  if (kind === null || !READABLE_KINDS.has(kind)) return undefined;
  if (kind === 'jpeg' && !jpegHeaderIsPicture(bytes, offset)) return undefined;
  return kind;
}

/** The byte patterns a picture of an accepted format begins with. A start is only a candidate; it counts once it opens. */
const START_PATTERNS: readonly Buffer[] = [
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG
  Buffer.from('GIF87a', 'latin1'),
  Buffer.from('GIF89a', 'latin1'),
  Buffer.from('RIFF', 'latin1'), // WebP: checked in full by recognisedImageKind
];

/** Every offset in the file, from `from` on, where a picture of an accepted format may begin. */
function candidateStarts(bytes: Buffer, from: number): number[] {
  const found = new Set<number>();
  for (const pattern of START_PATTERNS) {
    for (let at = bytes.indexOf(pattern, from); at !== -1; at = bytes.indexOf(pattern, at + 1)) {
      found.add(at);
    }
  }
  return [...found].sort((x, y) => x - y);
}

/**
 * Walks the file's pictures and fingerprints each through `one`. The first picture starts the
 * file and must open. After it, every byte of the rest of the file (and of the first picture's
 * metadata, where a thumbnail sits) is looked at: each start of an accepted format that opens as
 * a picture is fingerprinted, and a start that does not open is no picture and is passed over.
 * Any number of other bytes between pictures is allowed. More than MAX_PICTURES_PER_FILE prints
 * is refused, never cut.
 */
export async function fingerprintEveryPicture(
  bytes: Buffer,
  one: (picture: Buffer) => Promise<PictureAnswer>
): Promise<FileAnswer> {
  const found = new Map<number, readonly Print[]>();
  let total = 0;

  const firstKind = recognisedImageKind(bytes.subarray(0, HEAD_BYTES));
  const first =
    firstKind !== null && READABLE_KINDS.has(firstKind)
      ? await openAt(bytes, 0, firstKind)
      : undefined;
  if (first === undefined) {
    const kind = recognisedImageKind(bytes.subarray(0, HEAD_BYTES));
    return { ok: false, reason: kind === null ? 'not-an-image' : 'unreadable' };
  }
  const firstAnswer = await one(bytes.subarray(0, first.length));
  if (!firstAnswer.ok) {
    return {
      ok: false,
      reason: firstAnswer.reason === 'too-many-frames' ? 'too-many' : 'unreadable',
    };
  }
  found.set(0, firstAnswer.prints);
  total += firstAnswer.prints.length;
  if (total > MAX_PICTURES_PER_FILE) return { ok: false, reason: 'too-many' };

  const starts = new Set<number>(candidateStarts(bytes, 1));
  // A picture an MPF index lists is a candidate too, even where no start byte says so.
  if (first.kind === 'jpeg') {
    for (const offset of mpfListedOffsets(bytes.subarray(0, first.length))) starts.add(offset);
  }
  for (const offset of [...starts].sort((x, y) => x - y)) {
    if (offset <= 0 || offset >= bytes.length) continue;
    const kind = readableHeaderKind(bytes, offset);
    if (kind === undefined) continue; // no readable header here: no picture, passed over
    // A readable header is a picture of the file: it must end in a fingerprint, or the file is refused.
    const picture = await openAt(bytes, offset, kind);
    if (picture === undefined) return { ok: false, reason: 'unreadable' };
    const answer = await one(bytes.subarray(offset, offset + picture.length));
    if (!answer.ok) {
      if (answer.reason === 'too-many-frames') return { ok: false, reason: 'too-many' };
      return { ok: false, reason: 'unreadable' };
    }
    found.set(offset, answer.prints);
    total += answer.prints.length;
    if (total > MAX_PICTURES_PER_FILE) return { ok: false, reason: 'too-many' };
  }

  const prints: Print[] = [];
  for (const start of [...found.keys()].sort((a, b) => a - b))
    prints.push(...(found.get(start) ?? []));
  return { ok: true, prints };
}

/** The picture that begins at `offset` and where it ends, or undefined when it does not open as one of the readable kinds. */
async function openAt(
  bytes: Buffer,
  offset: number,
  kind: string
): Promise<{ kind: string; length: number } | undefined> {
  const length = await pictureEnd(kind as RasterKind, memorySource(bytes.subarray(offset)));
  return length === undefined ? undefined : { kind, length };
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
