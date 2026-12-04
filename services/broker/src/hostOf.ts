import type { TenantDescriptor } from '@branchleft/ghost-platform-render-core';

/** The hostname the slots file keys its gate entries on. See hostOf.md. */
export function hostOf(descriptor: TenantDescriptor, demoZone: string): string {
  return descriptor.hostname.kind === 'ours'
    ? `${descriptor.hostname.sub}.${demoZone}`
    : descriptor.hostname.fqdn;
}
