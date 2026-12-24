/**
 * The types the picture check shares: one print per frame, what a fingerprint
 * answers, and the check that decides on the prints. The check is the safety
 * service's answer (ask.ts); until one is handed in, the gateway refuses every
 * picture when STORAGE_GATEWAY_PICTURE_CHECK is on.
 */

/** One frame's fingerprint: the PDQ hash (canonical base64 of 32 bytes) and its quality. */
export interface Print {
  readonly hash: string;
  readonly quality: number;
}

export type FingerprintFailure =
  | 'empty'
  | 'too-large'
  | 'queue-full'
  | 'no-child'
  | 'timeout'
  | 'crashed'
  | 'memory'
  | 'bad-answer'
  | 'closed'
  | 'refused-by-child';

export type FingerprintOutcome =
  | { readonly ok: true; readonly prints: readonly Print[]; readonly childPid?: number }
  | { readonly ok: false; readonly reason: FingerprintFailure; readonly detail?: string };

/**
 * Decides on a picture's prints. Resolves 'clean' to store it, 'refused' to
 * refuse it. Any throw or any other value is a refusal.
 */
export type PrintsCheck = (prints: readonly Print[]) => Promise<'clean' | 'refused'>;
