import { DbRegisterReader, type PortalDbReader } from '../dbReaders.js';
import { loadSigningConfig } from './approvalSignature.js';
import { ServiceConfigError } from './config.js';
import type { ServiceOptions } from './service.js';

type ApprovalSigningOption = NonNullable<ServiceOptions['approvalSigning']>;

/**
 * The approval signing of a deployment (workspace#5359), from the environment. Off (the default),
 * nothing is signed and nothing is read. On, the key file is required, and the site name of each
 * tenant is read from the portal register over `reader`: a deployment with no database source
 * cannot sign, so it does not start.
 *
 * Raises:
 *   ServiceConfigError naming the variable that is missing or the reason it refuses to start.
 */
export function approvalSigningFrom(
  environment: Readonly<Record<string, string | undefined>>,
  reader: PortalDbReader | undefined
): ApprovalSigningOption | undefined {
  let config;
  try {
    config = loadSigningConfig(environment);
  } catch (error) {
    throw new ServiceConfigError(error instanceof Error ? error.message : 'approval signing is misconfigured');
  }
  if (!config.enabled) return undefined;
  if (config.keyPath === undefined) {
    throw new ServiceConfigError('APPROVAL_SIGNING_KEY_FILE is required when APPROVAL_SIGNING_ENABLED is on');
  }
  if (reader === undefined) {
    throw new ServiceConfigError(
      'APPROVAL_SIGNING_ENABLED needs PROVISIONING_TENANT_SOURCE=database: the site name is read from the register (approval-name-source-missing)'
    );
  }
  const names = new DbRegisterReader(reader);
  return {
    keyPath: config.keyPath,
    siteNameOf: async (tenantId) => (await names.read(tenantId))?.slug,
  };
}
