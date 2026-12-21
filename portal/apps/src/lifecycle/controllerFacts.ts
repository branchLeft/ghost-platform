import type { ControllerPromotion, PromotionSource } from './promotionSteps.js';

// The two facts the controller must put in the portal database for the lifecycle
// worker to act on them: which promotions are PROMOTED, and which host names a
// live site publishes. Neither exists there today. Writing them needs a table the
// portal database does not have, and a grant to the controller's login that is
// not in the closed list of grants the design allows. See the PR for the exact
// grant. Until then the worker reads through `FactReader`, and nothing is wired.

/** Reads the controller's facts from the portal database. Throws when it cannot read them. */
export interface FactReader {
  /** Every promotion recorded as PROMOTED, with its demo and request. */
  promotedRequests(): Promise<readonly { readonly demoId: string; readonly requestId: string }[]>;
  /** Every host name whose latest recorded fact says it is published now. */
  liveNames(): Promise<readonly string[]>;
}

/** The worker's promotion source, reading only the PROMOTED facts. */
export function promotionSourceFromFacts(reader: FactReader): PromotionSource {
  return {
    async promotions(): Promise<readonly ControllerPromotion[]> {
      const rows = await reader.promotedRequests();
      return rows.map((row) => ({ ...row, state: 'PROMOTED' }));
    },
  };
}

/**
 * Loads the live names once, before a pass writes anything, and answers
 * exact-match questions from them. A name is matched whole: `abc` never matches
 * `abcd`, and case is kept. An unreadable answer throws here, so the pass refuses
 * before any write.
 */
export async function loadLiveNames(
  reader: FactReader
): Promise<(label: string) => Promise<boolean>> {
  const names = new Set(await reader.liveNames());
  return async (label) => names.has(label);
}
