import type { FingerprintFailure } from './prints.js';

/**
 * Why a picture was refused, one kind each. A refusal counts in exactly one
 * kind's counter, and the kinds name no picture, name, folder or hash.
 *
 * A match is never counted, by design: no metric may change because of one,
 * since the safety service's own sealed record is where a match is known.
 *
 *   cannot-answer   the safety service said it could not answer
 *   timeout         the safety service, or a fingerprint child, took too long
 *   service-error   no socket, a cut or malformed answer, a child that could not start
 *   queue-full      every child busy and the waiting line full
 *   crashed         a fingerprint child exited while it held a picture
 *   memory          a fingerprint child went over its memory limit
 *   unreadable      a picture the gateway cannot read or will not take: a bad or truncated
 *                   file, too many frames or pixels, empty, SVG, an icon, TIFF, HEIF, animated PNG
 */
export const REFUSAL_KINDS = [
  'cannot-answer',
  'timeout',
  'service-error',
  'queue-full',
  'crashed',
  'memory',
  'unreadable',
] as const;

export type RefusalKind = (typeof REFUSAL_KINDS)[number];

export type RefusalCounts = Readonly<Record<RefusalKind, number>>;

export interface RefusalCounters {
  count(kind: RefusalKind): void;
  value(kind: RefusalKind): number;
  snapshot(): RefusalCounts;
}

export function createRefusalCounters(): RefusalCounters {
  const totals = Object.fromEntries(REFUSAL_KINDS.map((k) => [k, 0])) as Record<
    RefusalKind,
    number
  >;
  return {
    count(kind: RefusalKind): void {
      totals[kind] += 1;
    },
    value(kind: RefusalKind): number {
      return totals[kind];
    },
    snapshot(): RefusalCounts {
      return { ...totals };
    },
  };
}

/** The kind of a fingerprint that did not answer. Every failure is a refusal; this only names it. */
export function kindOfFingerprintFailure(reason: FingerprintFailure): RefusalKind {
  switch (reason) {
    case 'empty':
    case 'too-large':
    case 'refused-by-child':
      return 'unreadable';
    case 'queue-full':
      return 'queue-full';
    case 'timeout':
      return 'timeout';
    case 'crashed':
      return 'crashed';
    case 'memory':
      return 'memory';
    case 'no-child':
    case 'bad-answer':
    case 'closed':
      return 'service-error';
  }
}
