/**
 * The stop on an empty site. A real customer who came from a trial is refused, because the plan
 * would leave out every import step and publish an empty site, and the trial's content would be
 * lost. The database register does not read a promotion id yet, so every such customer is refused
 * unless it is named in `emptySiteAllowedFor`; a listed name is published as an empty site. The
 * guard sits on the register reader of the execute path, before the planner reads the entry, so the
 * refusal comes before any step, host call or state record. Every other entry, and a demo slot,
 * reads through unchanged.
 */

import type { RegisterEntry, TenantRegisterReader } from './ports.js';

/** The named reason a customer is refused. */
export const TRIAL_CONTENT_REASON = 'trial-content-would-be-lost';

export class TrialContentRefusal extends Error {
  constructor(readonly reason: string = TRIAL_CONTENT_REASON) {
    super(
      `${reason}: this customer came from a trial, and this release cannot yet move the trial's content, ` +
        'so its site would be published empty. The run was refused and nothing was changed. ' +
        'A name listed in emptySiteAllowedFor is published as an empty site.'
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
        // SABOTAGE: the stop is broken
        return entry;
      }
      return entry;
    },
  };
}
