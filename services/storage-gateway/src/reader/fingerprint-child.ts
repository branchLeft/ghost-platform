/**
 * The fingerprint child: one file in, one answer out, then it ends. It runs in
 * its own process, started by fingerprint-pool.ts for that one file and never
 * reused, so nothing a file leaves behind reaches the next. It holds no key,
 * reads no environment, and reads and writes only its standard streams.
 *
 * Protocol, on its standard input: a frame is four bytes, big-endian length, then
 * that many bytes of file. On its standard output it writes one line of JSON,
 * `{"ok":true,"frames":[{"hash","quality"}...]}` with one entry for EVERY picture
 * in the file (every frame, every page, every further picture: see
 * pictures-in-file.ts), or `{"ok":false,"reason":"..."}`. Then it exits.
 *
 * The PDQ hash is the adapter's own reader (pictures/shared/pdq.cjs, byte-identical
 * with adapters/scanning-storage/src/pdq.js). A picture with several frames is
 * hashed frame by frame: each frame is decoded by sharp and re-encoded as a PNG,
 * which pdq.cjs then reads like any single picture. The re-encoding is lossless.
 *
 * This file is loaded as TypeScript under the test runner (through its own tests,
 * compiled first when it needs its siblings) and compiled to dist/ for the image.
 * It reads its shared PDQ copy through createRequire, the same either way.
 */
import type { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';
import {
  fingerprintEveryPicture,
  MAX_PICTURES_PER_FILE,
  type PictureAnswer,
} from './pictures-in-file.js';

const require = createRequire(import.meta.url);

/**
 * Most frames one picture may have. The contract counts every frame as a picture, so the file's
 * total (MAX_PICTURES_PER_FILE, 300) is the only limit a frame meets; a picture above it is refused, never cut.
 */
export const MAX_FRAMES = MAX_PICTURES_PER_FILE;
/** Most pixels over all frames of one picture (width times height times frames), as the adapter reads a single picture. */
export const MAX_TOTAL_PIXELS = 100_000_000;
/** Most file bytes the child reads. Matches the adapter's own bound. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** The reasons a child may answer with. The reader maps each one to a contract answer. */
export type ChildFailure =
  | 'empty'
  | 'too-large'
  | 'too-many'
  | 'not-an-image'
  | 'unreadable'
  | 'decoder-unavailable'
  | 'bad-frame';

interface PdqModule {
  pdqHashOfImage(buffer: Buffer): Promise<{
    hashes: string[];
    quality: number | null;
    reason: string | null;
  }>;
}

interface SharpMetadata {
  readonly format?: string;
  readonly width?: number;
  readonly height?: number;
  readonly pages?: number;
  readonly pageHeight?: number;
}
type SharpFactory = (
  input: Buffer,
  options?: { page?: number; limitInputPixels?: number | false; failOn?: string }
) => {
  metadata(): Promise<SharpMetadata>;
  png(): { toBuffer(): Promise<Buffer> };
};

export type FileOutcome =
  | { readonly ok: true; readonly frames: readonly { hash: string; quality: number }[] }
  | { readonly ok: false; readonly reason: ChildFailure };

/** The answer for one file: a print for every picture in it, or the one reason it has none. */
export async function fingerprintFile(bytes: Buffer): Promise<FileOutcome> {
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.length > MAX_FILE_BYTES) return { ok: false, reason: 'too-large' };
  const pdq = loadPdq();
  const sharp = loadSharp();
  if (pdq === undefined || sharp === undefined) return { ok: false, reason: 'decoder-unavailable' };

  const found = await fingerprintEveryPicture(bytes, (picture) =>
    fingerprintPicture(picture, pdq, sharp)
  );
  if (!found.ok) return { ok: false, reason: found.reason };
  return { ok: true, frames: found.prints.map((p) => ({ hash: p.hash, quality: p.quality })) };
}

/** One picture, frame by frame. Its answer is one print per frame, or the reason it has none. */
async function fingerprintPicture(
  bytes: Buffer,
  pdq: PdqModule,
  sharp: SharpFactory
): Promise<PictureAnswer> {
  let meta: SharpMetadata;
  try {
    meta = await sharp(bytes, { limitInputPixels: false, failOn: 'error' }).metadata();
  } catch {
    return { ok: false, reason: 'not-an-image' };
  }
  const frames = meta.pages ?? 1;
  if (frames > MAX_FRAMES) return { ok: false, reason: 'too-many-frames' };
  if (!meta.width || !meta.height) return { ok: false, reason: 'not-an-image' };
  const pageHeight = meta.pageHeight ?? meta.height;
  if (meta.width * pageHeight * frames > MAX_TOTAL_PIXELS) {
    return { ok: false, reason: 'too-many-pixels' };
  }

  const prints: { hash: string; quality: number }[] = [];
  for (let page = 0; page < frames; page += 1) {
    const frame =
      frames === 1
        ? bytes
        : await sharp(bytes, { page, limitInputPixels: false, failOn: 'error' })
            .png()
            .toBuffer()
            .catch(() => undefined);
    if (frame === undefined) return { ok: false, reason: 'frame-unreadable' };
    const result = await pdq.pdqHashOfImage(frame);
    // A picture with real transparency has a hash of its white and of its black
    // drawing as well as of its stored pixels; each one is asked about.
    if (result.hashes.length === 0 || result.quality === null) {
      return { ok: false, reason: 'frame-unreadable' };
    }
    for (const hash of result.hashes) prints.push({ hash, quality: result.quality });
  }
  return { ok: true, prints: prints.map((p) => ({ hash: p.hash, quality: p.quality })) };
}

function loadPdq(): PdqModule | undefined {
  try {
    return require('../pictures/shared/pdq.cjs') as PdqModule;
  } catch {
    return undefined;
  }
}

function loadSharp(): SharpFactory | undefined {
  try {
    const sharp = require('sharp') as SharpFactory & { cache(options: boolean): void };
    // One picture at a time, and no decoded-image cache: the child ends after its file anyway.
    sharp.cache(false);
    return sharp;
  } catch {
    return undefined;
  }
}

/** Reads one file from the standard input, answers it on the standard output, and ends. */
export function serve(input: Readable, output: Writable): void {
  // Chunks are kept apart until the whole frame is in: joining on every chunk copies the file over and over.
  let chunks: Buffer[] = [];
  let held = 0;
  let length = -1;
  let answered = false;
  input.on('data', (chunk: Buffer) => {
    if (answered) return;
    chunks.push(chunk);
    held += chunk.length;
    if (length < 0) {
      if (held < 4) return;
      length = Buffer.concat(chunks, held).readUInt32BE(0);
      if (length > MAX_FILE_BYTES) {
        answered = true;
        return finish({ ok: false, reason: 'too-large' });
      }
    }
    if (held < 4 + length) return;
    answered = true;
    const frame = Buffer.from(Buffer.concat(chunks, held).subarray(4, 4 + length));
    chunks = [];
    fingerprintFile(frame)
      .catch((): FileOutcome => ({ ok: false, reason: 'bad-frame' }))
      .then(finish);
  });

  function finish(outcome: FileOutcome): void {
    output.write(
      `${JSON.stringify(outcome.ok ? { ok: true, frames: outcome.frames } : outcome)}\n`,
      () => process.exit(0)
    );
  }
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  serve(process.stdin, process.stdout);
}
