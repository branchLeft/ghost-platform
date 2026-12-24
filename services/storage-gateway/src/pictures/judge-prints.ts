import { recognisedImageKind } from './shared/index.js';
import type { ByteSource } from './source.js';
import type { FingerprintOutcome, PrintsCheck } from './prints.js';
import { kindOfFingerprintFailure, type RefusalCounters, type RefusalKind } from './refusals.js';

/** Most bytes one picture may carry into the fingerprint child: the adapter's own bound. */
export const MAX_FINGERPRINT_BYTES = 64 * 1024 * 1024;

export type Fingerprinter = (bytes: Buffer) => Promise<FingerprintOutcome>;

/**
 * Caps how many pictures are held in memory for judgement at once. A picture
 * is read whole before it is fingerprinted, so this bounds the gateway's memory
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

const HEAD_BYTES = 64 * 1024;
const RASTER = new Set(['jpeg', 'png', 'gif', 'webp']);

/**
 * Stores a raster picture only when it has a fingerprint and the check says
 * clean. Bytes that are not a raster picture (video, documents) have nothing to
 * fingerprint and are left to admitPicture, so they come back 'clean' here. A
 * missing fingerprinter or check refuses a picture; so does every failure on the way.
 * Each refusal made here is counted once in `counts`, in its own kind. A refusal
 * by the check itself is counted by the check, not here.
 */
export async function judgePrints(
  source: ByteSource,
  fingerprint: Fingerprinter | undefined,
  check: PrintsCheck | undefined,
  counts?: RefusalCounters,
  gate?: ReadGate
): Promise<'clean' | 'refused'> {
  const refuse = (kind: RefusalKind): 'refused' => {
    counts?.count(kind);
    return 'refused';
  };
  const head = await source.read(0, Math.min(source.size, HEAD_BYTES));
  const kind = recognisedImageKind(head);
  if (kind === null || !RASTER.has(kind)) return 'clean';
  if (fingerprint === undefined || check === undefined) return refuse('service-error');
  if (source.size > MAX_FINGERPRINT_BYTES) return refuse('unreadable');
  if (gate !== undefined && !gate.enter()) return refuse('queue-full');
  let outcome: Awaited<ReturnType<Fingerprinter>>;
  try {
    const bytes = await source.read(0, source.size);
    if (bytes.length !== source.size) return refuse('unreadable');
    outcome = await fingerprint(bytes);
  } catch {
    return refuse('service-error');
  } finally {
    gate?.leave();
  }
  if (!outcome.ok) return refuse(kindOfFingerprintFailure(outcome.reason));
  let verdict: unknown;
  try {
    verdict = await check(outcome.prints);
  } catch {
    return refuse('service-error');
  }
  return verdict === 'clean' ? 'clean' : 'refused';
}
