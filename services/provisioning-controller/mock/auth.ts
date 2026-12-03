import type { Credentials as ServiceCredentials } from '../src/service/auth.js';

/**
 * The mock's credentials: a fixed owner credential and a map from each tenant
 * credential value to the one tenant it was issued for. The mock is for tests
 * and is not in the image; it is served by the same handlers as the service.
 */
export interface Credentials {
  readonly owner: string;
  /** Credential value to the one tenant id it is issued for. */
  readonly tenants: ReadonlyMap<string, string>;
}

/** The mock's credentials in the form the handlers check. */
export function serviceCredentials(credentials: Credentials): ServiceCredentials {
  return {
    owner: credentials.owner,
    tenantOf: (presented) => credentials.tenants.get(presented),
    belongsTo: (presented, tenantId) => credentials.tenants.get(presented) === tenantId,
  };
}
