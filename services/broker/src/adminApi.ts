import type { SlotName, TenantDescriptor } from '@branchleft/ghost-platform-render-core';

/** Called between starting the unit and clearing the drain flag. See adminApi.md#why-this-shape. */
export interface AdminApiClient {
  /**
   * `tagline` is optional: on a fresh build it becomes Ghost's `description`;
   * absent means blank, as before. Ignored on a later configure.
   */
  configure(
    baseUrl: string,
    descriptor: TenantDescriptor,
    slot: SlotName,
    tagline?: string
  ): Promise<void>;
  /** Drops whatever this client keeps for `slot`; called once a reset has wiped it. */
  forget?(slot: SlotName): Promise<void>;
}
