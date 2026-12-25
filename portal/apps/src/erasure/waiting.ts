/** The one read of the owner's database layer that this command makes. */
export interface ErasuresWaitingSource {
  erasuresWaiting(): Promise<{ readonly count: number; readonly oldest: Date | null }>;
}

/**
 * The line the control host reads: how many erasures are still to be carried out
 * and, only when there is one, the oldest moment one was asked for, in seconds.
 * The moment is left out, never 0, when nothing waits, so an age is never
 * counted from 1970.
 */
export async function erasuresWaitingLine(source: ErasuresWaitingSource): Promise<string> {
  const { count, oldest } = await source.erasuresWaiting();
  return JSON.stringify({
    waiting: count,
    ...(oldest === null ? {} : { oldest_requested_at: Math.floor(oldest.getTime() / 1000) }),
  });
}
