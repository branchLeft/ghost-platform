import type { TenantKind } from './tenantKind.js';
import type { PlacementRing } from './tenantSettings.js';

/**
 * The advisory lock that orders every write of a placement is `PLACEMENT_LOCK_KEY`, defined once in
 * `estatePlacement.ts` beside the allocation that takes it (`OwnerDb.approveAndPlace`). Registering
 * a tenant with its host and slot takes the same key, so an allocation and a registration cannot
 * both see a host's last place and both take it.
 */

/** A tenant, with where it runs, to be put in the register as one unit. */
export interface TenantEntry {
  readonly tenantId: string;
  readonly name: string;
  /** The site's title, in the customer's words. Required: an entry with none is refused. */
  readonly publicationName: string;
  readonly kind: TenantKind;
  readonly identityOrgId: string;
  readonly placement: {
    readonly ring: PlacementRing;
    readonly host: string;
    readonly slot: number;
  };
}

/** What `registerAndPlace` did to the register. */
export type RegisterAndPlaceOutcome = 'created' | 'placed' | 'unchanged';

/** Why an entry was refused. Fixed words; nothing in them is a value. */
export type EntryRefusal =
  | 'ENTRY_DIFFERS'
  | 'ENTRY_INVALID'
  | 'NAME_TAKEN'
  | 'ORGANISATION_TAKEN'
  | 'PLACEMENT_DIFFERS'
  | 'PLACEMENT_TAKEN'
  | 'PLACEMENT_FULL'
  | 'TENANT_LEFT';

/** The entry was refused and the register is as it was. */
export class EntryRefusedError extends Error {
  constructor(readonly reason: EntryRefusal) {
    super(`the entry was refused: ${reason}`);
    this.name = 'EntryRefusedError';
  }
}
