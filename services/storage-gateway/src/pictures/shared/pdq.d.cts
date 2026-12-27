// Types for pdq.cjs, a byte-identical copy of adapters/scanning-storage/src/pdq.js.
// The copy test in test/pictures-pdq-copies.test.ts fails if the two differ.

export interface PdqResult {
  readonly hash: string | null;
  readonly quality: number | null;
  readonly reason: string | null;
}

export declare function pdqHashOfImage(
  buffer: Buffer,
  options?: { maxBytes?: number; maxPixels?: number }
): Promise<PdqResult>;
export declare const MAX_IMAGE_BYTES: number;
export declare const MAX_IMAGE_PIXELS: number;
export declare const REASON: Readonly<Record<string, string>>;
