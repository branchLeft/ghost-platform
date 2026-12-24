/**
 * Why a picture was refused, one kind each. A refusal counts in exactly one
 * kind's counter, and the kinds name no picture, name, folder or hash.
 *
 * A match is never counted, by design: no metric may change because of one.
 * A no-answer (reader or safety service) is counted on its own no-answer
 * counter (ask.ts, reader-client.ts), not here.
 *
 *   cannot-answer   the safety service said it could not answer
 *   service-error   the gateway's picture check is not wired (no reader or no check)
 *   queue-full      the reader had no place free for the whole time limit, or the gateway's gate was full
 *   unreadable      the reader could not read the file (its own fault), or the gateway will not take it
 *   too-large       a file over the picture limit, or the reader's own too-large refusal
 *   too-many        the reader's refusal: more than 300 pictures in one file
 */
export const REFUSAL_KINDS = [
  'cannot-answer',
  'service-error',
  'queue-full',
  'unreadable',
  'too-large',
  'too-many',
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
