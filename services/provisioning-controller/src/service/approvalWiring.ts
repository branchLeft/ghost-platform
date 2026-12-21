import { DbRegisterReader, type PortalDbReader } from '../dbReaders.js';
import { loadSigningConfig } from './approvalSignature.js';
import { ServiceConfigError } from './config.js';
import type { ServiceOptions } from './service.js';

type ApprovalSigningOption = NonNullable<ServiceOptions['approvalSigning']>;

/** Reads the demo's own id for a tenant, as the demo host's slot record holds it. */
export type DemoIdSource = (tenantId: string) => Promise<string | undefined>;

/**
 * The approval signing of a deployment (workspace#5359), from the environment. Off (the default),
 * nothing is signed and nothing is read. On, the key file is required, the site name is read from
 * the portal register over `reader`, and the demo's own id is read from `demoIdSource`. Each of
 * these is required: a deployment that cannot read one of them does not start.
 *
 * Raises:
 *   ServiceConfigError naming the variable or the source that is missing.
 */
export function approvalSigningFrom(
  environment: Readonly<Record<string, string | undefined>>,
  reader: PortalDbReader | undefined,
  demoIdSource: DemoIdSource | undefined
): ApprovalSigningOption | undefined {
  let config;
  try {
    config = loadSigningConfig(environment);
  } catch (error) {
    throw new ServiceConfigError(
      error instanceof Error ? error.message : 'approval signing is misconfigured'
    );
  }
  if (!config.enabled) return undefined;
  if (config.keyPath === undefined) {
    throw new ServiceConfigError(
      'APPROVAL_SIGNING_KEY_FILE is required when APPROVAL_SIGNING_ENABLED is on'
    );
  }
  if (reader === undefined) {
    throw new ServiceConfigError(
      'APPROVAL_SIGNING_ENABLED needs PROVISIONING_TENANT_SOURCE=database: the site name is read from the register (approval-name-source-missing)'
    );
  }
  if (demoIdSource === undefined) {
    throw new ServiceConfigError(
      'APPROVAL_SIGNING_ENABLED needs the demo id source: the demo host holds the demo id in its slot record, and the portal does not yet expose it to the controller (approval-demo-id-source-missing)'
    );
  }
  const names = new DbRegisterReader(reader);
  return {
    keyPath: config.keyPath,
    sources: {
      siteNameOf: async (tenantId) => (await names.read(tenantId))?.slug,
      demoIdOf: demoIdSource,
    },
  };
}
