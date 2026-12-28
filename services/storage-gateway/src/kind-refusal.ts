import { constants, createGunzip } from 'node:zlib';

/**
 * Upload kinds the storage gateway refuses on every plan: SVG (and gzip-compressed
 * svgz) and icons (ICO, CUR, ICNS). Decided by the file's own bytes first, then by
 * the object name and by the declared content type. Any one of the three refuses.
 * Mirrors the pure, bounded style of adapters/scanning-storage/src/media-kind.js.
 */

/** The most of a body read before its kind is decided. A body this size or smaller is decided whole. */
export const KIND_SNIFF_BYTES = 64 * 1024;

/** Why an upload was refused. Logged only; the caller sees one fixed refusal. */
export type KindReason = 'name' | 'type' | 'svg' | 'svgz' | 'icon' | 'gzip-image' | 'undecided';

/** What the request says about its object, besides its bytes. */
export interface KindClaims {
  /** The object key (the decoded path after the bucket). Only its last name segment is read. */
  readonly name?: string;
  /** The declared Content-Type. Parameters and case are ignored. */
  readonly contentType?: string;
  /**
   * True with the picture check off: a gzip body named as an image is then left to
   * the gunzip-and-judge path, so only an svg inside it is refused. Every other
   * rule, including an undecided markup start, applies as with the picture check on.
   * Absent: the gzip-image rule applies too.
   */
  readonly svgOnly?: boolean;
}

const REFUSED_EXTENSIONS: ReadonlySet<string> = new Set(['svg', 'svgz', 'ico', 'cur', 'icns']);
const REFUSED_TYPES: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/x-icns',
  'image/icns',
]);
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'apng',
  'jpg',
  'jpeg',
  'jpe',
  'jfif',
  'gif',
  'webp',
  'avif',
  'heic',
  'heif',
  'bmp',
  'tif',
  'tiff',
  'jxl',
  'jp2',
]);
const XML_EXTENSIONS: ReadonlySet<string> = new Set(['xml']);

const ICO_HEADER = Buffer.from([0x00, 0x00, 0x01, 0x00]);
const CUR_HEADER = Buffer.from([0x00, 0x00, 0x02, 0x00]);
const ICNS_HEADER = Buffer.from('icns', 'latin1');
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

/** The Content-Type a request declares, from its headers; a repeated header yields its first value. */
export function contentTypeOf(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>
): string | undefined {
  const raw = headers['content-type'];
  return Array.isArray(raw) ? (raw[0] as string | undefined) : (raw as string | undefined);
}

function lastExtension(name: string): string | undefined {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot < 0 ? undefined : base.slice(dot + 1).toLowerCase();
}

function mediaType(contentType: string | undefined): string | undefined {
  return contentType?.split(';')[0]?.trim().toLowerCase();
}

function claimsImage(claims: KindClaims): boolean {
  const ext = claims.name === undefined ? undefined : lastExtension(claims.name);
  const type = mediaType(claims.contentType);
  return (ext !== undefined && IMAGE_EXTENSIONS.has(ext)) || (type?.startsWith('image/') ?? false);
}

function claimsXmlOrImage(claims: KindClaims): boolean {
  const ext = claims.name === undefined ? undefined : lastExtension(claims.name);
  const type = mediaType(claims.contentType);
  return (
    claimsImage(claims) ||
    (ext !== undefined && XML_EXTENSIONS.has(ext)) ||
    type === 'application/xml' ||
    type === 'text/xml' ||
    (type?.endsWith('+xml') ?? false)
  );
}

/** Refused by object name or declared type, decided without reading any byte. */
export function nameOrTypeKindReason(claims: KindClaims): KindReason | undefined {
  const ext = claims.name === undefined ? undefined : lastExtension(claims.name);
  if (ext !== undefined && REFUSED_EXTENSIONS.has(ext)) return 'name';
  const type = mediaType(claims.contentType);
  if (type !== undefined && REFUSED_TYPES.has(type)) return 'type';
  return undefined;
}

function isIconHeader(head: Buffer): boolean {
  const first4 = head.subarray(0, 4);
  return first4.equals(ICO_HEADER) || first4.equals(CUR_HEADER) || first4.equals(ICNS_HEADER);
}

/** The XML text of the bytes: BOM and UTF-16 (with or without a BOM) read as text, the rest as bytes. */
function decodeXmlText(head: Buffer): string {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return head.toString('latin1', 3);
  if (head[0] === 0xff && head[1] === 0xfe) return head.toString('utf16le', 2);
  const evenLength = head.length - (head.length % 2);
  if (head[0] === 0xfe && head[1] === 0xff) {
    return Buffer.from(head.subarray(2, evenLength)).swap16().toString('utf16le');
  }
  if (head[0] === 0x3c && head[1] === 0x00) return head.toString('utf16le');
  if (head[0] === 0x00 && head[1] === 0x3c) {
    return Buffer.from(head.subarray(0, evenLength)).swap16().toString('utf16le');
  }
  return head.toString('latin1');
}

type Verdict = 'svg' | 'other' | 'undecided';

const XML_SPACE = /[ \t\r\n]/;
const ROOT_NAME = /<([A-Za-z_][\w.-]*)/y;

/** Index just past a doctype that starts at `at`, or -1 when it is not complete yet. */
function doctypeEnd(text: string, at: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = at + 2; i < text.length; i += 1) {
    const c = text[i];
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[') depth += 1;
    else if (c === ']') depth -= 1;
    else if (c === '>' && depth <= 0) return i + 1;
  }
  return -1;
}

/**
 * Whether the document's root element is svg. Skips a BOM, whitespace, XML
 * declarations, processing instructions, comments and a doctype. Reads only
 * the text it is given: a start it cannot finish is undecided unless the
 * text is the whole body.
 */
function svgRoot(text: string, complete: boolean): Verdict {
  const undecided = (): Verdict => (complete ? 'other' : 'undecided');
  let at = 0;
  for (;;) {
    while (at < text.length && XML_SPACE.test(text[at] as string)) at += 1;
    if (at >= text.length) return undecided();
    if (text[at] !== '<') return 'other';
    if (text.startsWith('<?', at)) {
      const end = text.indexOf('?>', at + 2);
      if (end < 0) return undecided();
      at = end + 2;
    } else if (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4);
      if (end < 0) return undecided();
      at = end + 3;
    } else if (/^<!doctype/i.test(text.slice(at, at + 9))) {
      const end = doctypeEnd(text, at);
      if (end < 0) return undecided();
      at = end;
    } else {
      ROOT_NAME.lastIndex = at;
      const match = ROOT_NAME.exec(text);
      if (match === null) return 'other';
      if (match.index + match[0].length === text.length && !complete) return 'undecided';
      const local = (match[1] as string).split(':').pop() as string;
      return local.toLowerCase() === 'svg' ? 'svg' : 'other';
    }
  }
}

/** The first `limit` bytes of a gzip stream's output; fewer when the stream ends or is corrupt. */
function gunzipHead(compressed: Buffer, limit: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const gunzip = createGunzip({ finishFlush: constants.Z_SYNC_FLUSH });
    const parts: Buffer[] = [];
    let got = 0;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      resolve(Buffer.concat(parts).subarray(0, limit));
    };
    gunzip.on('data', (piece: Buffer) => {
      parts.push(piece);
      got += piece.length;
      if (got >= limit) finish();
    });
    gunzip.on('error', finish);
    gunzip.on('end', finish);
    gunzip.end(compressed);
  });
}

/** What the bytes read so far settle: `settled` once no further byte can change the kind. */
export interface KindVerdict {
  readonly settled: boolean;
  readonly reason?: KindReason;
}

/** How far the bytes may be read: `ended` when input is the whole body, `limit` the most read before a decision. */
export interface ProbeBounds {
  readonly ended: boolean;
  readonly limit: number;
}

/**
 * Judges the bytes read so far. Settles early whenever they decide the kind
 * (an icon header, an svg root, a non-svg start), so a body is held only as
 * long as it is undecided. Settles at the bound or the end of the body.
 */
export async function kindProbe(
  input: Buffer,
  claims: KindClaims,
  bounds: ProbeBounds
): Promise<KindVerdict> {
  const byClaim = nameOrTypeKindReason(claims);
  if (byClaim !== undefined) return { settled: true, reason: byClaim };
  // The bound is enforced here, whatever the caller passed: nothing past it is read.
  const head = input.length > KIND_SNIFF_BYTES ? input.subarray(0, KIND_SNIFF_BYTES) : input;
  const whole = bounds.ended && head.length === input.length;
  const final = bounds.ended || input.length >= bounds.limit;
  const undecidedReason = claimsXmlOrImage(claims) ? 'undecided' : undefined;
  if (isIconHeader(head)) return { settled: true, reason: 'icon' };
  if (head.length >= 2 && head.subarray(0, 2).equals(GZIP_MAGIC)) {
    if (claims.svgOnly !== true && claimsImage(claims)) {
      return { settled: true, reason: 'gzip-image' };
    }
    const inner = await gunzipHead(head, KIND_SNIFF_BYTES);
    const verdict = svgRoot(decodeXmlText(inner), false);
    if (verdict === 'svg') return { settled: true, reason: 'svgz' };
    if (verdict === 'other' && (inner.length >= 4 || final)) return { settled: true };
    return final ? { settled: true, reason: undecidedReason } : { settled: false };
  }
  const verdict = svgRoot(decodeXmlText(head), whole);
  if (verdict === 'svg') return { settled: true, reason: 'svg' };
  if (verdict === 'other' && (head.length >= 4 || final)) return { settled: true };
  return final ? { settled: true, reason: undecidedReason } : { settled: false };
}

/**
 * The kind refusal for an upload, or undefined when it may be stored. `input`
 * is the first bytes of the body: the whole body when `complete`, else at most
 * KIND_SNIFF_BYTES of it. Name and declared type are checked too.
 */
export async function kindRefusal(
  input: Buffer,
  complete: boolean,
  claims: KindClaims
): Promise<KindReason | undefined> {
  const verdict = await kindProbe(input, claims, { ended: complete, limit: KIND_SNIFF_BYTES });
  return verdict.reason;
}
