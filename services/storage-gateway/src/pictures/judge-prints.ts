import { recognisedImageKind } from './shared/index.js';
import type { ByteSource } from './source.js';
import type { Print, PrintsCheck } from './prints.js';
import type { ReaderCall, ReaderOutcome } from './reader-client.js';
import { MAX_FRAMES, type NoAnswerCounter } from './ask.js';
import type { RefusalCounters, RefusalKind } from './refusals.js';

/** Most bytes one picture may carry to the reader: the gateway's picture limit. */
export const MAX_FINGERPRINT_BYTES = 64 * 1024 * 1024;

/**
 * Caps how many pictures are held in memory for judgement at once. A picture
 * is read whole before the reader is asked, so this bounds the gateway's memory
 * for pictures: a picture past the cap is refused as queue-full, before it is read.
 */
export interface ReadGate {
  enter(): boolean;
  leave(): void;
}

export function createReadGate(limit: number): ReadGate {
  let held = 0;
  return {
    enter(): boolean {
      if (held >= limit) return false;
      held += 1;
      return true;
    },
    leave(): void {
      held = Math.max(0, held - 1);
    },
  };
}

export interface JudgeOptions {
  /** Asks the picture reader for a file's prints. Absent while the check is on: every picture is refused. */
  readonly reader: ReaderCall | undefined;
  /** Decides on the prints (the safety service, asked in questions of at most MAX_FRAMES). */
  readonly check: PrintsCheck | undefined;
  /** Every technical refusal is counted here, in its kind. */
  readonly counts?: RefusalCounters;
  /** Reader requests that got no answer. */
  readonly readerNoAnswer?: NoAnswerCounter;
  readonly gate?: ReadGate;
  /** The whole picture check's time limit: the reader, its busy retries and every safety question share it. */
  readonly deadlineMs: number;
  /** Pause between a busy answer and the next try. Default 200 ms. */
  readonly busyRetryMs?: number;
  /** The upload's own signal: when it aborts, the upload was given up and nothing is stored. */
  readonly signal?: AbortSignal;
}

const HEAD_BYTES = 64 * 1024;
const RASTER = new Set(['jpeg', 'png', 'gif', 'webp']);
const DEFAULT_BUSY_RETRY_MS = 200;

type ReadStep =
  | { readonly ok: true; readonly prints: readonly Print[] }
  | { readonly ok: false; readonly kind?: RefusalKind };

/**
 * Stores a raster picture only when the reader reads it and the check says
 * clean for every frame. Bytes that are not a raster picture are left to
 * admitPicture, so they come back 'clean' here. Each refusal is counted once,
 * in its kind (or on the no-answer counter); a match is counted nowhere.
 */
export async function judgePrints(
  source: ByteSource,
  options: JudgeOptions
): Promise<'clean' | 'refused'> {
  const refuse = (kind: RefusalKind): 'refused' => {
    options.counts?.count(kind);
    return 'refused';
  };
  const head = await source.read(0, Math.min(source.size, HEAD_BYTES));
  const kind = recognisedImageKind(head);
  if (kind === null || !RASTER.has(kind)) return 'clean';
  if (options.reader === undefined || options.check === undefined) return refuse('service-error');
  if (source.size > MAX_FINGERPRINT_BYTES) return refuse('too-large');
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const signal =
    options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
  if (options.gate !== undefined && !(await enterGate(options.gate, options, signal))) {
    // Given up by the upload: nothing is counted. Past the picture's time limit: queue-full.
    return options.signal?.aborted ? 'refused' : refuse('queue-full');
  }
  try {
    const bytes = await source.read(0, source.size);
    if (bytes.length !== source.size) return refuse('unreadable');
    const read = await readPrints(bytes, options, signal);
    if (!read.ok) {
      // A kind is counted here; no kind means already counted (no answer) or the upload was given up.
      return read.kind === undefined ? 'refused' : refuse(read.kind);
    }
    return await checkPrints(read.prints, options, signal);
  } finally {
    if (options.gate !== undefined) options.gate.leave();
  }
}

/**
 * Takes a place in the gate, waiting for one inside the picture's time limit, as the reader's
 * busy answer is waited for. A place is taken before the picture is read, so the gate still
 * bounds the pictures held in memory; a waiting upload holds no picture.
 */
async function enterGate(
  gate: ReadGate,
  options: JudgeOptions,
  signal: AbortSignal
): Promise<boolean> {
  const retryMs = options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS;
  for (;;) {
    if (gate.enter()) return true;
    if (signal.aborted) return false;
    if (!(await pause(retryMs, signal))) return false;
  }
}

/**
 * Asks the reader until it answers, or the time limit or the upload ends it.
 * Busy is retried inside the time limit; a busy answer is never a clean.
 */
async function readPrints(
  bytes: Buffer,
  options: JudgeOptions,
  signal: AbortSignal
): Promise<ReadStep> {
  const reader = options.reader as ReaderCall;
  const retryMs = options.busyRetryMs ?? DEFAULT_BUSY_RETRY_MS;
  for (;;) {
    if (options.signal?.aborted) return { ok: false };
    if (signal.aborted) return { ok: false, kind: 'queue-full' };
    const outcome: ReaderOutcome = await reader(bytes, signal);
    if (options.signal?.aborted) return { ok: false };
    if (outcome.kind === 'read') return { ok: true, prints: outcome.prints };
    if (outcome.kind === 'refused') return { ok: false, kind: outcome.reason };
    if (outcome.kind === 'no-answer') {
      // A late or half answer, or a reader that is down: counted once, here.
      options.readerNoAnswer?.increment();
      return { ok: false };
    }
    if (!(await pause(retryMs, signal))) {
      return options.signal?.aborted ? { ok: false } : { ok: false, kind: 'queue-full' };
    }
  }
}

/** Asks the safety service in questions of at most MAX_FRAMES; the first refusal ends it. */
async function checkPrints(
  prints: readonly Print[],
  options: JudgeOptions,
  signal: AbortSignal
): Promise<'clean' | 'refused'> {
  const check = options.check as PrintsCheck;
  for (let start = 0; start < prints.length; start += MAX_FRAMES) {
    let verdict: unknown;
    try {
      verdict = await check(prints.slice(start, start + MAX_FRAMES), signal);
    } catch {
      verdict = 'refused';
    }
    if (options.signal?.aborted) return 'refused';
    if (verdict !== 'clean') return 'refused';
  }
  return 'clean';
}

/** Waits for ms, or until the signal ends. True when the full pause passed. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
