/**
 * Whether a tenant is a promotion comes from the controller's own record, never from a register
 * row alone. The guard sits on the register reader the planner uses: an approved promotion whose id
 * the entry does not carry is refused, so it can never be planned as a direct sign-up and publish an
 * empty site; an entry that names another promotion than the approved one, or one that is not
 * approved, is refused too. A tenant with no approved promotion reads through unchanged.
 */

import { ImportRefusal } from './promotionImport.js';
import type { RegisterEntry, TenantRegisterReader } from './ports.js';

/** The controller's own record: the id of the approved, not yet promoted request for a tenant. */
export interface ApprovedPromotionLookup {
  approvedFor(tenantId: string): Promise<string | undefined>;
}

export function guardPromotionRegister(
  reader: TenantRegisterReader,
  lookup: ApprovedPromotionLookup
): TenantRegisterReader {
  return {
    read: async (tenantId: string): Promise<RegisterEntry | undefined> => {
      const entry = await reader.read(tenantId);
      if (entry === undefined) return undefined;
      const approved = await lookup.approvedFor(tenantId);
      if (approved === undefined) {
        if (entry.promotionId !== undefined) throw new ImportRefusal('promotion-not-approved');
        return entry;
      }
      if (entry.promotionId === undefined) throw new ImportRefusal('promotion-id-not-set');
      if (entry.promotionId !== approved) throw new ImportRefusal('promotion-mismatch');
      return entry;
    },
  };
}
