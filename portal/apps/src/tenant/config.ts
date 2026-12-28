import type { BlockList } from 'node:net';
import {
  ConfigError,
  parseOrigin,
  parseOutputs,
  parsePort,
  parseTrustedProxyList,
  readText,
  requireEnv,
  type FileReader,
} from '../shell/config.js';
import { loadProvisioningSettings, type ProvisioningSettings } from './provisioningSettings.js';

export interface TenantPortalConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly projectId: string;
  /** The organisation customers sign up into; absent until the sign-in service has one. */
  readonly prospectOrgId?: string;
  readonly publicOrigin: string;
  readonly secureCookies: boolean;
  readonly databaseUrl: string;
  readonly port: number;
  /** Set by `PORTAL_TRUSTED_PROXIES`; absent, sign-in is not rate limited. */
  readonly trustedProxies?: BlockList;
  /** Set by `PORTAL_PROVISIONING_URL`; absent, there is no demo screen. */
  readonly provisioning?: ProvisioningSettings;
  /** Set by `PORTAL_ALLOW_PLACEHOLDER_COPY=1`; otherwise a tenant is never shown an unfilled placeholder. */
  readonly allowPlaceholderCopy: boolean;
}

/** Off unless the variable is exactly `1`; `0` and unset are off, anything else stops the process. */
export function parseAllowPlaceholderCopy(value: string | undefined): boolean {
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new ConfigError('PORTAL_ALLOW_PLACEHOLDER_COPY must be 1 or 0');
}

/**
 * Everything the tenant portal needs, from its own variables. The database
 * login's URL is read from a file, never the environment, and the application
 * ids come from the reconciler's outputs file. The organisations admitted are
 * not read here: the portal asks its register at each sign-in.
 */
export function loadTenantConfig(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): TenantPortalConfig {
  const outputs = parseOutputs(read(requireEnv(env, 'PORTAL_OUTPUTS_FILE')));
  const origin = parseOrigin(env['PORTAL_PUBLIC_ORIGIN']);
  const trustedProxies = parseTrustedProxyList(env, 'PORTAL_TRUSTED_PROXIES');
  const provisioning = loadProvisioningSettings(env, read);
  return {
    issuer: requireEnv(env, 'PORTAL_ISSUER_URL'),
    clientId: outputs.clientIds.portal,
    projectId: outputs.projectId,
    ...(outputs.prospectOrgId === undefined ? {} : { prospectOrgId: outputs.prospectOrgId }),
    publicOrigin: origin.origin,
    secureCookies: origin.secureCookies,
    databaseUrl: read(requireEnv(env, 'PORTAL_DATABASE_URL_FILE')).trim(),
    port: parsePort(env['PORT'], 8080),
    allowPlaceholderCopy: parseAllowPlaceholderCopy(env['PORTAL_ALLOW_PLACEHOLDER_COPY']),
    ...(trustedProxies === undefined ? {} : { trustedProxies }),
    ...(provisioning === undefined ? {} : { provisioning }),
  };
}
