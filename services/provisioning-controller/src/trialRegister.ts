/**
 * The stop on an empty site. A real customer who came from a trial is planned as a promotion only
 * when the controller has a promotion id for it; without one the plan would leave out every import
 * step and publish an empty site, and the trial's content would be lost. The guard sits on the
 * register reader of the execute path, before the planner reads the entry, so the refusal comes
 * before any step, host call or state record. A customer named in `emptySiteAllowedFor` is let
 * through as it was before; every other entry, and a demo slot, reads through unchanged.
 */

import type { RegisterEntry, TenantRegisterReader } from './ports.js';

/** The named reason a customer is refused. */
export const TRIAL_CONTENT_REASON = 'trial-content-would-be-lost';

export class TrialContentRefusal extends Error {
  constructor(readonly reason: string = TRIAL_CONTENT_REASON) {
    super(
      `${reason}: this customer came from a trial but has no promotion id, so its site would be published empty. ` +
        'Approve its promotion so the id is set, or name it in emptySiteAllowedFor.'
    );
    this.name = 'TrialContentRefusal';
  }
}

export function guardTrialRegister(
  reader: TenantRegisterReader,
  emptySiteAllowedFor: readonly string[]
): TenantRegisterReader {
  return {
    read: async (tenantId: string): Promise<RegisterEntry | undefined> => {
      const entry = await reader.read(tenantId);
      if (entry === undefined) return undefined;
      const listed = entry.slug !== undefined && emptySiteAllowedFor.includes(entry.slug);
      if (entry.fromTrial === true && entry.promotionId === undefined && !listed) {
        throw new TrialContentRefusal();
      }
      return entry;
    },
  };
}
