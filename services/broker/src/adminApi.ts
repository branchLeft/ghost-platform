import type { SlotName, TenantDescriptor } from '@branchleft/ghost-platform-render-core';
import type { SiteChoices } from './ghostAdmin/siteChoices.js';

/** Called between starting the unit and clearing the drain flag. See adminApi.md#why-this-shape. */
export interface AdminApiClient {
  /** `choices` is the visitor's own; it is written on a first build only. */
  configure(
    baseUrl: string,
    descriptor: TenantDescriptor,
    slot: SlotName,
    choices?: SiteChoices
  ): Promise<void>;
  /** Drops whatever this client keeps for `slot`; called once a reset has wiped it. */
  forget?(slot: SlotName): Promise<void>;
}
