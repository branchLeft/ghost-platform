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
  /** The latest state of each host name with a fact. A name with none is absent. */
  nameStates(): Promise<ReadonlyMap<string, 'published' | 'withdrawn'>>;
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

/** A name with no fact: its state is unknown, and the worker refuses it. */
export class UnknownNameError extends Error {
  constructor() {
    super('no recorded fact says whether this host name is published');
    this.name = 'UnknownNameError';
  }
}

/**
 * Loads the name states once, before a pass writes anything. The answer for a
 * name is exact (`abc` never matches `abcd`, and case is kept): published is
 * true, withdrawn false, and no fact throws `UnknownNameError`. An unreadable
 * answer throws here, before any write.
 */
export async function loadLiveNames(
  reader: FactReader
): Promise<(label: string) => Promise<boolean>> {
  const states = await reader.nameStates();
  return async (label) => {
    const state = states.get(label);
    if (state === undefined) throw new UnknownNameError();
    return state === 'published';
  };
}
