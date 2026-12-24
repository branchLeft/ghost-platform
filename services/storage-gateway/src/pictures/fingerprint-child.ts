/**
 * The fingerprint child: one picture in, one answer out. It runs in its own
 * process under the lock that fingerprint-pool.ts starts it with (see the
 * README's "Picture fingerprints" section for what that lock does and does
 * not give). It holds no storage or signing key, and it reads and writes only
 * its standard streams.
 *
 * Protocol, on its standard input: a frame is four bytes, big-endian length,
 * then that many bytes of picture. For each frame it writes one line of JSON
 * on its standard output: `{"ok":true,"frames":[{"hash","quality"}...]}` with
 * one entry per frame, or `{"ok":false,"reason":"..."}`. Frames are answered
 * in the order they arrive; the parent sends the next only after the answer.
 *
 * The PDQ hash is the adapter's own reader (shared/pdq.cjs, byte-identical
 * with adapters/scanning-storage/src/pdq.js). A picture with several frames
 * is hashed frame by frame: each frame is decoded by sharp and re-encoded as
 * a PNG, which pdq.cjs then reads like any single picture. The re-encoding is
 * lossless, so a frame's hash is the hash of its pixels.
 *
 * This file is loaded as TypeScript under the test runner and compiled to
 * dist/ for the image; it imports only node: built-ins and reads its own
 * siblings through createRequire, so it runs the same either way.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Most frames one picture may have. Above it the picture is refused, never cut. */
export const MAX_FRAMES = 100;
/** Most pixels over all frames (width times height times frames), as the adapter reads a single picture. */
export const MAX_TOTAL_PIXELS = 100_000_000;
/** Most picture bytes one frame may carry. Matches the adapter's own bound. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Resident size above which the child ends itself after answering. */
export const RSS_LIMIT_BYTES = 512 * 1024 * 1024;

interface PdqModule {
  pdqHashOfImage(buffer: Buffer): Promise<{
    hash: string | null;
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

export interface FrameAnswer {
  readonly hash: string;
  readonly quality: number;
}

export type ChildFailure =
  | 'empty'
  | 'too-large'
  | 'too-many-frames'
  | 'too-many-pixels'
  | 'not-an-image'
  | 'decoder-unavailable'
  | 'frame-unreadable'
  | 'bad-frame';

/**
 * The answer for one picture: one entry per frame, or the one reason it has
 * no answer. A picture with no answer is refused by the caller.
 */
export async function fingerprintBytes(
  bytes: Buffer
): Promise<{ ok: true; frames: FrameAnswer[] } | { ok: false; reason: ChildFailure }> {
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.length > MAX_FRAME_BYTES) return { ok: false, reason: 'too-large' };
  const pdq = loadPdq();
  const sharp = loadSharp();
  if (pdq === undefined || sharp === undefined) return { ok: false, reason: 'decoder-unavailable' };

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

  const answers: FrameAnswer[] = [];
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
    if (result.hash === null || result.quality === null) {
      return { ok: false, reason: 'frame-unreadable' };
    }
    answers.push({ hash: result.hash, quality: result.quality });
  }
  return { ok: true, frames: answers };
}

function loadPdq(): PdqModule | undefined {
  try {
    return require('./shared/pdq.cjs') as PdqModule;
  } catch {
    return undefined;
  }
}

function loadSharp(): SharpFactory | undefined {
  try {
    const sharp = require('sharp') as SharpFactory & { cache(options: boolean): void };
    // One picture at a time, and no decoded-image cache kept between pictures: the cache is what held the memory.
    sharp.cache(false);
    return sharp;
  } catch {
    return undefined;
  }
}

/** Runs the protocol on the standard streams until the parent closes its end. */
export function serve(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  rssLimitBytes: number = RSS_LIMIT_BYTES
): void {
  // Chunks are kept apart until a whole frame is in: joining on every chunk copies the picture over and over.
  let chunks: Buffer[] = [];
  let held = 0;
  let chain: Promise<void> = Promise.resolve();

  const handle = (frame: Buffer): void => {
    chain = chain.then(async () => {
      const answer = await fingerprintBytes(frame).catch(
        (): { ok: false; reason: ChildFailure } => ({ ok: false, reason: 'bad-frame' })
      );
      output.write(`${JSON.stringify(answer.ok ? { ok: true, frames: answer.frames } : answer)}\n`);
      // Ended after the answer when over the limit: the parent starts a fresh child for the next picture.
      if (process.memoryUsage.rss() > rssLimitBytes) process.exit(0);
    });
  };

  let length = -1;
  input.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    held += chunk.length;
    for (;;) {
      if (length < 0) {
        if (held < 4) return;
        length = Buffer.concat(chunks, held).readUInt32BE(0);
        if (length > MAX_FRAME_BYTES) {
          output.write('{"ok":false,"reason":"too-large"}\n');
          input.removeAllListeners('data');
          return;
        }
      }
      if (held < 4 + length) return;
      const all = Buffer.concat(chunks, held);
      const frame = Buffer.from(all.subarray(4, 4 + length));
      const rest = all.subarray(4 + length);
      chunks = rest.length > 0 ? [rest] : [];
      held = rest.length;
      length = -1;
      handle(frame);
    }
  });
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  serve(process.stdin, process.stdout);
}
