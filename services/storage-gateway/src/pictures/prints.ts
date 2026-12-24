/**
 * The types the picture check shares: one print per frame, and the check that
 * decides on a picture's prints. The prints come from the picture reader
 * (reader-client.ts); the check is the safety service's answer (ask.ts).
 */

/** One frame's fingerprint: the PDQ hash (canonical base64 of 32 bytes) and its quality. */
export interface Print {
  readonly hash: string;
  readonly quality: number;
}

/**
 * Decides on a picture's prints. Resolves 'clean' to store it, 'refused' to
 * refuse it. Any throw or any other value is a refusal. The signal ends the wait.
 */
export type PrintsCheck = (
  prints: readonly Print[],
  signal: AbortSignal
) => Promise<'clean' | 'refused'>;
