import { recognisedImageKind } from './shared/index.js';
import type { ByteSource } from './source.js';
import type { FingerprintOutcome, PrintsCheck } from './prints.js';

/** Most bytes one picture may carry into the fingerprint child: the adapter's own bound. */
export const MAX_FINGERPRINT_BYTES = 64 * 1024 * 1024;

export type Fingerprinter = (bytes: Buffer) => Promise<FingerprintOutcome>;

const HEAD_BYTES = 64 * 1024;
const RASTER = new Set(['jpeg', 'png', 'gif', 'webp']);

/**
 * Stores a raster picture only when it has a fingerprint and the check says
 * clean. Bytes that are not a raster picture (video, documents) have nothing to
 * fingerprint and are left to admitPicture, so they come back 'clean' here. A
 * missing fingerprinter or check refuses a picture; so does every failure on the way.
 */
export async function judgePrints(
  source: ByteSource,
  fingerprint: Fingerprinter | undefined,
  check: PrintsCheck | undefined
): Promise<'clean' | 'refused'> {
  const head = await source.read(0, Math.min(source.size, HEAD_BYTES));
  const kind = recognisedImageKind(head);
  if (kind === null || !RASTER.has(kind)) return 'clean';
  if (fingerprint === undefined || check === undefined) return 'refused';
  if (source.size > MAX_FINGERPRINT_BYTES) return 'refused';
  try {
    const bytes = await source.read(0, source.size);
    if (bytes.length !== source.size) return 'refused';
    const outcome = await fingerprint(bytes);
    if (!outcome.ok) return 'refused';
    return (await check(outcome.prints)) === 'clean' ? 'clean' : 'refused';
  } catch {
    return 'refused';
  }
}
