import type { SlotName, TenantDescriptor } from '@branchleft/ghost-platform-render-core';

/** Called between starting the unit and clearing the drain flag. See adminApi.md#why-this-shape. */
export interface AdminApiClient {
  configure(baseUrl: string, descriptor: TenantDescriptor, slot: SlotName): Promise<void>;
  /** Drops whatever this client keeps for `slot`; called once a reset has wiped it. */
  forget?(slot: SlotName): Promise<void>;
}
